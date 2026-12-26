import { describe, it, expect, vi } from "vitest";

vi.mock("../../supabase", () => ({ createServerSupabase: vi.fn() }));
vi.mock("../../storage", () => ({ deleteFile: vi.fn(), listFiles: vi.fn(async () => []) }));

import { createServerSupabase } from "../../supabase";
import { tableDb } from "../../../__tests__/helpers/tableDb";

import {
    NonRetryableJobError,
    processClaimedJob,
    retryDelayMs,
    createDbJobPool,
    createDbJobClaimGate,
    startDbJobRunner,
    stopDbJobRunner,
    runDbJobRetentionSweep,
} from "../runner";
import { DbJobDeferredError, type DbJob } from "../types";

type Update = {
    table: string;
    payload: Record<string, unknown>;
    id?: string;
    filters: Record<string, unknown>;
};

// Chainable double recording db_jobs updates/deletes; rpc is injectable.
function makeDb(opts?: {
    rpc?: () => Promise<{ data: unknown; error: { message: string } | null }>;
    selectData?: unknown[];
    /** Rows served by id-keyset pages (`gt id`, `limit`), like PostgREST. */
    keysetRows?: { id: string }[];
}) {
    const updates: Update[] = [];
    const deletes: Record<string, unknown>[] = [];
    function from(table: string) {
        const state: {
            op: string;
            payload?: Record<string, unknown>;
            filters: Record<string, unknown>;
        } = { op: "select", filters: {} };
        const b: Record<string, unknown> = {
            update(payload: Record<string, unknown>) {
                state.op = "update";
                state.payload = payload;
                return b;
            },
            delete() {
                state.op = "delete";
                return b;
            },
            select() {
                return b;
            },
            eq(col: string, val: unknown) {
                state.filters[col] = val;
                return b;
            },
            neq(col: string, val: unknown) {
                const key = `neq:${col}`;
                const previous = state.filters[key];
                state.filters[key] =
                    previous === undefined
                        ? val
                        : Array.isArray(previous)
                          ? [...previous, val]
                          : [previous, val];
                return b;
            },
            lt(col: string, val: unknown) {
                state.filters[`lt:${col}`] = val;
                return b;
            },
            in(col: string, vals: unknown[]) {
                state.filters[col] = vals;
                return b;
            },
            order() {
                return b;
            },
            gt(col: string, val: unknown) {
                state.filters[`gt:${col}`] = val;
                return b;
            },
            limit(n: number) {
                state.filters.limit = n;
                return b;
            },
            then(onF: (v: unknown) => unknown) {
                if (state.op === "update")
                    updates.push({
                        table,
                        payload: state.payload!,
                        id: state.filters.id as string,
                        filters: { ...state.filters },
                    });
                if (state.op === "delete")
                    deletes.push({ table, ...state.filters });
                const after = state.filters["gt:id"] as string | undefined;
                const page = opts?.keysetRows
                    ?.filter((row) => !after || row.id > after)
                    .slice(0, state.filters.limit as number);
                const value =
                    state.op === "select"
                        ? { data: page ?? opts?.selectData ?? [], error: null }
                        : { data: null, error: null };
                return Promise.resolve(value).then(onF);
            },
        };
        return b;
    }
    return {
        updates,
        deletes,
        from,
        rpc:
            opts?.rpc ??
            (async () => ({ data: [], error: null })),
    };
}

const JOB = (over: Partial<DbJob> = {}): DbJob => ({
    id: "job-1",
    kind: "test.kind",
    payload: {},
    status: "running",
    attempts: 1,
    max_attempts: 3,
    run_at: "2026-08-21T00:00:00Z",
    claimed_at: "2026-08-21T00:00:01Z",
    finished_at: null,
    last_error: null,
    dedupe_key: null,
    result: null,
    created_at: "2026-08-21T00:00:00Z",
    ...over,
});


/** One claim through the production pool, then wait for the claimed jobs. */
async function claimAndRun(
    db: unknown,
    handlers: Parameters<typeof createDbJobPool>[1],
    failureHooks: Parameters<typeof createDbJobPool>[2] = {},
    claimGate = createDbJobClaimGate(),
) {
    const pool = createDbJobPool(db as never, handlers, failureHooks, { claimGate });
    await pool.fill();
    await pool.drain();
}

describe("retryDelayMs", () => {
    it("backs off exponentially and caps at 30 minutes", () => {
        expect(retryDelayMs(1)).toBe(30_000);
        expect(retryDelayMs(2)).toBe(90_000);
        expect(retryDelayMs(3)).toBe(270_000);
        expect(retryDelayMs(10)).toBe(30 * 60 * 1000);
    });
});

describe("processClaimedJob fencing", () => {
    // A stale 'running' job is reclaimed by design (that IS crash recovery),
    // so two runners can hold the same row — and the "dead" one may not be
    // dead, just paused. Addressing a terminal write by id alone lets that
    // zombie mark `done` a job that is running right now, or drag a finished
    // job back to `pending` and run it a second time. `claimed_at` + `attempts`
    // name one specific claim, so only the current claimant can finalize.
    const FENCE = {
        id: "job-1",
        status: "running",
        attempts: 1,
        claimed_at: "2026-08-21T00:00:01Z",
    };

    it("fences the done write to this claim", async () => {
        const db = makeDb();
        await processClaimedJob(
            db as never,
            { "test.kind": async () => undefined },
            JOB(),
        );
        expect(db.updates[0].filters).toEqual(FENCE);
    });

    it("fences the retry write to this claim", async () => {
        const db = makeDb();
        await processClaimedJob(
            db as never,
            {
                "test.kind": async () => {
                    throw new Error("transient");
                },
            },
            JOB({ attempts: 1, max_attempts: 3 }),
        );
        expect(db.updates[0].payload.status).toBe("pending");
        expect(db.updates[0].filters).toEqual(FENCE);
    });

    it("fences the permanent-failure write to this claim", async () => {
        const db = makeDb();
        await processClaimedJob(
            db as never,
            {
                "test.kind": async () => {
                    throw new Error("fatal");
                },
            },
            JOB({ attempts: 3, max_attempts: 3 }),
        );
        expect(db.updates[0].payload.status).toBe("failed");
        expect(db.updates[0].filters).toEqual({ ...FENCE, attempts: 3 });
    });

    it("fails a NonRetryableJobError immediately, with attempts left", async () => {
        // A job the domain REFUSES is not a job the network flaked on.
        // Account deletion for the only owner of a live organization will be
        // refused identically on every one of its 20 attempts; retrying it
        // for hours buries the reason and leaves the user's request in limbo.
        const db = makeDb();
        await processClaimedJob(
            db as never,
            {
                "test.kind": async () => {
                    throw new NonRetryableJobError("refused by the domain");
                },
            },
            JOB({ attempts: 1, max_attempts: 20 }),
        );
        expect(db.updates[0].payload.status).toBe("failed");
        expect(db.updates[0].payload.last_error).toBe("refused by the domain");
        expect(db.updates[0].payload.finished_at).toBeTruthy();
        expect(db.updates[0].filters).toEqual(FENCE);
    });

    it("fences the unknown-kind write to this claim", async () => {
        const db = makeDb();
        await processClaimedJob(db as never, {}, JOB());
        expect(db.updates[0].payload.status).toBe("failed");
        expect(db.updates[0].filters).toEqual(FENCE);
    });
});

describe("processClaimedJob", () => {
    it("marks a successful job done and persists the handler's result", async () => {
        const db = makeDb();
        await processClaimedJob(
            db as never,
            { "test.kind": async () => ({ out: 42 }) },
            JOB(),
        );
        expect(db.updates).toHaveLength(1);
        expect(db.updates[0].payload).toMatchObject({
            status: "done",
            result: { out: 42 },
        });
        expect(db.updates[0].id).toBe("job-1");
    });

    it("reschedules a failed job with backoff while attempts remain", async () => {
        const db = makeDb();
        await processClaimedJob(
            db as never,
            {
                "test.kind": async () => {
                    throw new Error("transient");
                },
            },
            JOB({ attempts: 1, max_attempts: 3 }),
        );
        const [u] = db.updates;
        expect(u.payload.status).toBe("pending");
        expect(u.payload.last_error).toContain("transient");
        const runAt = new Date(u.payload.run_at as string).getTime();
        // First retry waits ~30s.
        expect(runAt - Date.now()).toBeGreaterThan(25_000);
        expect(runAt - Date.now()).toBeLessThan(35_000);
    });

    it("retries export.build when a required document read fails", async () => {
        const db = makeDb();
        await processClaimedJob(
            db as never,
            { "export.build": async () => { throw new Error("Object storage download failed"); } },
            JOB({ kind: "export.build" }),
        );
        expect(db.updates[0].payload).toMatchObject({ status: "pending", last_error: "Object storage download failed" });
        expect(db.updates[0].payload.finished_at).toBeUndefined();
    });

    it("defers a quiet-period job without consuming its retry attempt", async () => {
        const db = makeDb();
        const runAt = new Date(Date.now() + 120_000).toISOString();
        await processClaimedJob(
            db as never,
            {
                "test.kind": async () => {
                    throw new DbJobDeferredError(runAt, "memory_quiet_period");
                },
            },
            JOB({ attempts: 2, max_attempts: 3 }),
        );
        expect(db.updates[0].payload).toMatchObject({
            status: "pending",
            attempts: 1,
            run_at: runAt,
            last_error: "memory_quiet_period",
        });
    });

    it("fails terminally once attempts are exhausted", async () => {
        const db = makeDb();
        await processClaimedJob(
            db as never,
            {
                "test.kind": async () => {
                    throw new Error("still broken");
                },
            },
            JOB({ attempts: 3, max_attempts: 3 }),
        );
        expect(db.updates[0].payload).toMatchObject({ status: "failed" });
    });

    it("keeps storage.cleanup pending with an effectively unbounded retry budget", async () => {
        const db = makeDb();
        await processClaimedJob(
            db as never,
            {
                "storage.cleanup": async () => {
                    throw new Error("storage unavailable");
                },
            },
            JOB({ kind: "storage.cleanup", attempts: 8, max_attempts: 8 }),
        );
        expect(db.updates[0].payload).toMatchObject({
            status: "pending",
            max_attempts: 2_147_483_647,
        });
    });

    it("fails an unknown kind immediately — retrying cannot fix it", async () => {
        const db = makeDb();
        await processClaimedJob(db as never, {}, JOB({ kind: "nope" }));
        expect(db.updates[0].payload).toMatchObject({ status: "failed" });
        expect(db.updates[0].payload.last_error).toContain("unknown job kind");
    });

    it("keeps an unknown cleanup kind retryable during rolling deploys", async () => {
        const db = makeDb();
        await processClaimedJob(
            db as never,
            {},
            JOB({
                kind: "storage.cleanup",
                attempts: 20,
                max_attempts: 20,
            }),
        );
        expect(db.updates[0].payload).toMatchObject({
            status: "pending",
            max_attempts: 2_147_483_647,
        });
    });
});

describe("job pool claim and run", () => {
    it("survives a claim failure (e.g. migration not applied) without throwing", async () => {
        const db = makeDb({
            rpc: async () => ({
                data: null,
                error: { message: "relation db_jobs does not exist" },
            }),
        });
        await expect(claimAndRun(db, {})).resolves.toBeUndefined();
    });

    it("processes every claimed job even when one handler rejects unexpectedly", async () => {
        const jobs = [JOB({ id: "a" }), JOB({ id: "b" })];
        const db = makeDb({ rpc: async () => ({ data: jobs, error: null }) });
        const seen: string[] = [];
        await claimAndRun(db, {
            "test.kind": async (_db, job) => {
                seen.push(job.id);
                if (job.id === "a") throw new Error("boom");
            },
        });
        expect(seen.sort()).toEqual(["a", "b"]);
    });
});

describe("startDbJobRunner", () => {
    it("starts new work while a slow job still holds its slot", async () => {
        vi.useFakeTimers();
        vi.stubEnv("DB_JOBS_POLL_MS", "600000");
        let releaseSlow!: () => void;
        const slow = new Promise<void>((resolve) => (releaseSlow = resolve));
        const queue = [JOB({ id: "slow" }), JOB({ id: "fast-1" }), JOB({ id: "fast-2" })];
        vi.mocked(createServerSupabase).mockReturnValue(
            makeDb({ rpc: async () => ({ data: queue.splice(0, 2), error: null }) }) as never,
        );
        const started: string[] = [];
        try {
            startDbJobRunner({
                "test.kind": async (_db, job) => {
                    started.push(job.id);
                    if (job.id === "slow") await slow;
                },
            });
            await vi.advanceTimersByTimeAsync(1_000);
            // fast-1 finishing frees its slot; fast-2 must not wait for "slow".
            expect(started).toEqual(["slow", "fast-1", "fast-2"]);
        } finally {
            releaseSlow();
            await stopDbJobRunner();
            vi.unstubAllEnvs();
            vi.useRealTimers();
        }
    });
});

/** Row ids the sweep deleted, whether one by one or as a batch. */
function deletedIds(deletes: Record<string, unknown>[]): string[] {
    return deletes.flatMap((d) =>
        Array.isArray(d.id) ? (d.id as string[]) : typeof d.id === "string" ? [d.id] : [],
    );
}

describe("runDbJobRetentionSweep", () => {
    it("deletes an expired export's storage object BEFORE dropping its row", async () => {
        const order: string[] = [];
        const db = makeDb({
            selectData: [
                { id: "e1", result: { storage_path: "exports/u/e1.json" } },
            ],
        });
        const origThen = db.deletes;
        await runDbJobRetentionSweep(db as never, {
            deleteStoredFile: async (path) => {
                order.push(`file:${path}`);
            },
        });
        expect(order).toEqual(["file:exports/u/e1.json"]);
        expect(deletedIds(origThen)).toContain("e1");
    });

    it("keeps the row when the artifact delete fails, so the next sweep retries", async () => {
        const db = makeDb({
            selectData: [
                { id: "e1", result: { storage_path: "exports/u/e1.json" } },
            ],
        });
        await runDbJobRetentionSweep(db as never, {
            deleteStoredFile: async () => {
                throw new Error("storage down");
            },
        });
        expect(deletedIds(db.deletes)).not.toContain("e1");
    });

    // The keep-to-retry promise above is only real if no OTHER deleter can
    // reach the row: the generic 7-day done purge carries no id filter, so
    // once finished_at ages past DONE_RETENTION_MS it would sweep the very
    // row step 1 preserved — erasing the only pointer to an artifact whose
    // delete is still failing, and leaking a full copy of the user's data.
    it("exempts export.build from the generic done purge — kept rows are retry state", async () => {
        const db = makeDb({
            selectData: [
                { id: "e1", result: { storage_path: "exports/u/e1.json" } },
            ],
        });
        await runDbJobRetentionSweep(db as never, {
            deleteStoredFile: async () => {
                throw new Error("storage down");
            },
        });
        const donePurge = db.deletes.find(
            (d) => d.status === "done" && "lt:finished_at" in d,
        );
        expect(donePurge).toBeDefined();
        expect(donePurge?.["neq:kind"]).toBe("export.build");
    });

    it("drains an export backlog larger than one batch in a single sweep", async () => {
        const keysetRows = Array.from({ length: 250 }, (_, i) => ({
            id: `e${String(i).padStart(3, "0")}`,
            result: { storage_path: `exports/u/${i}.json` },
        }));
        const db = makeDb({ keysetRows });
        const deleted: string[] = [];
        await runDbJobRetentionSweep(db as never, {
            deleteStoredFile: async (path) => {
                deleted.push(path);
            },
        });
        expect(deleted).toHaveLength(250);
        expect(deletedIds(db.deletes)).toHaveLength(250);
    });

    it("removes a batch's artifacts concurrently and their rows together", async () => {
        const keysetRows = Array.from({ length: 40 }, (_, i) => ({
            id: `e${String(i).padStart(3, "0")}`,
            result: { storage_path: `exports/u/${i}.json` },
        }));
        const db = makeDb({ keysetRows });
        let inFlight = 0;
        let peak = 0;
        await runDbJobRetentionSweep(db as never, {
            deleteStoredFile: async () => {
                peak = Math.max(peak, ++inFlight);
                await new Promise((resolve) => setTimeout(resolve, 1));
                inFlight--;
            },
        });
        expect(peak).toBeGreaterThan(1);
        expect(peak).toBeLessThanOrEqual(8);
        expect(db.deletes.filter((d) => Array.isArray(d.id))).toHaveLength(1);
    });

    it("never sweeps failed cleanup rows that own private object pointers", async () => {
        const db = makeDb();
        await runDbJobRetentionSweep(db as never);
        const failedPurge = db.deletes.find(
            (d) => d.status === "failed" && "lt:finished_at" in d,
        );
        expect(failedPurge?.["neq:kind"]).toEqual(["storage.cleanup", "document.cleanup", "export.build"]);
    });

    describe("export files no result names", () => {
        const DAY_MS = 24 * 60 * 60 * 1000;
        const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
        const exportRow = (id: string, status: string, finishedDaysAgo: number, result: unknown = null) => ({
            id, kind: "export.build", status, result,
            payload: { userId: "u1", type: "account" }, finished_at: daysAgo(finishedDaysAgo),
        });
        /** Sweep `rows` over `keys` in storage; what is left of each. */
        async function sweep(rows: ReturnType<typeof exportRow>[], keys: string[], failDelete = false) {
            const stored = new Set(keys);
            const { db, tables } = tableDb({ db_jobs: rows });
            await runDbJobRetentionSweep(db, {
                listStoredFiles: async (prefix) => [...stored].filter((key) => key.startsWith(prefix)),
                deleteStoredFile: async (key) => {
                    if (failDelete) throw new Error("storage down");
                    stored.delete(key);
                },
            });
            return { files: [...stored], rows: tables.db_jobs.map((row) => row.id) };
        }

        it("removes a failed export's files after a day and keeps its row for inspection", async () => {
            expect(await sweep(
                [exportRow("old", "failed", 2), exportRow("new", "failed", 0.5)],
                ["exports/u1/old-1-a.json", "exports/u1/old-2-a.json", "exports/u1/new-1-a.json"],
            )).toEqual({ files: ["exports/u1/new-1-a.json"], rows: ["old", "new"] });
        });

        it("drops a failed export's row at 30 days, once its files are gone", async () => {
            const rows = () => [exportRow("old", "failed", 31)];
            const keys = ["exports/u1/old-1-a.json"];
            expect(await sweep(rows(), keys)).toEqual({ files: [], rows: [] });
            // A row whose files could not be deleted is what the next sweep retries from.
            expect(await sweep(rows(), keys, true)).toEqual({ files: keys, rows: ["old"] });
        });

        it("removes what a finished export's crashed attempt left beside its file", async () => {
            expect(await sweep(
                [exportRow("done", "done", 2, { storage_path: "exports/u1/done-2-a.json" })],
                ["exports/u1/done-1-a.json", "exports/u1/done-2-a.json"],
            )).toEqual({ files: [], rows: [] });
        });
    });
});

describe("explicit failure hooks", () => {
    it("forwards failure hooks through batch dispatch only after recording terminal failure", async () => {
        const job = JOB({ attempts: 3 });
        const db = makeDb({ rpc: async () => ({ data: [job], error: null }) });
        const hook = vi.fn(async (seenDb, seenJob) => {
            expect(seenDb).toBe(db);
            expect(seenJob).toBe(job);
            expect(db.updates[0].payload.status).toBe("failed");
        });
        await claimAndRun(db, { "test.kind": async () => { throw new Error("terminal"); } }, { "test.kind": hook });
        expect(hook).toHaveBeenCalledOnce();
    });
    it("does not call terminal hooks for retryable or deferred work", async () => {
        const db = makeDb();
        const hook = vi.fn();
        for (const error of [new Error("transient"), new DbJobDeferredError(new Date(Date.now() + 5000).toISOString(), "wait")]) {
            await processClaimedJob(db as never, { "test.kind": async () => { throw error; } }, JOB(), { "test.kind": hook });
        }
        expect(hook).not.toHaveBeenCalled();
        expect(db.updates.every(row => row.payload.status === "pending")).toBe(true);
    });
    it("contains a hook failure without abandoning later batch jobs", async () => {
        const db = makeDb({ rpc: async () => ({ data: [JOB({ attempts: 3 }), JOB({ id: "next", kind: "success" })], error: null }) });
        const hook = vi.fn(async () => { throw new Error("hook unavailable"); });
        await claimAndRun(db, { "test.kind": async () => { throw new Error("terminal"); }, success: async () => {} }, { "test.kind": hook });
        expect(hook).toHaveBeenCalledOnce();
        expect(db.updates.find(row => row.id === "next")?.payload.status).toBe("done");
    });

    // memory_consolidation_results rows exist only so a retried
    // memory.consolidate job applies each scope once. Nothing else deletes
    // them, so without this step the table grew without bound for the life of
    // the deployment.
    it("prunes curator receipts once their job row is old enough to sweep", async () => {
        const db = makeDb();
        await runDbJobRetentionSweep(db as never);
        const receiptPurge = db.deletes.find(
            (d) => d.table === "memory_consolidation_results",
        );
        expect(receiptPurge).toBeDefined();
        expect(receiptPurge?.["lt:created_at"]).toEqual(expect.any(String));
    });
});

// The stale threshold is how a crashed worker's job gets back in the queue.
// It must measure a silent worker, not a long job: before the runner renewed
// its lease, a handler that legitimately ran past the threshold was claimed
// again while still working, every finished run's `done` write was fenced
// out by the next claim, and the row ended `failed` as "worker died mid-run"
// after max_attempts successful runs. (The claim SQL's half is exercised
// against a real database in __tests__/integration/dbJobs.supabase.test.ts.)
describe("job lease renewal", () => {
    /** A handler that stays in flight until `finish` is called. */
    function longJob() {
        let finish!: () => void;
        const done = new Promise<void>((resolve) => (finish = resolve));
        return { handler: async () => { await done; return { ok: true }; }, finish };
    }
    const renewals = (rpc: ReturnType<typeof vi.fn>) =>
        rpc.mock.calls.filter(([name]) => name === "renew_db_job_lease");

    it("renews this claim's lease while the handler runs, and stops when it settles", async () => {
        vi.useFakeTimers();
        try {
            const rpc = vi.fn(async () => ({ data: true, error: null }));
            const db = makeDb({ rpc: rpc as never });
            const { handler, finish } = longJob();
            const run = processClaimedJob(db as never, { "test.kind": handler }, JOB());

            // 12 minutes of work: past the 10-minute stale threshold.
            await vi.advanceTimersByTimeAsync(12 * 60_000);
            expect(renewals(rpc)).toHaveLength(12);
            // Addressed to one claim of one row, exactly like the fence.
            expect(renewals(rpc)[0][1]).toEqual({
                p_id: "job-1",
                p_attempts: 1,
                p_claimed_at: "2026-08-21T00:00:01Z",
            });

            finish();
            await run;
            // The outcome is still written to the claim it was handed: a
            // renewal never moves the fencing token.
            expect(db.updates).toHaveLength(1);
            expect(db.updates[0].payload).toMatchObject({ status: "done", result: { ok: true } });
            expect(db.updates[0].filters).toMatchObject({
                id: "job-1",
                status: "running",
                attempts: 1,
                claimed_at: "2026-08-21T00:00:01Z",
            });

            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(renewals(rpc)).toHaveLength(12);
        } finally {
            vi.useRealTimers();
        }
    });

    it("costs a job that finishes within the interval nothing", async () => {
        const rpc = vi.fn(async () => ({ data: true, error: null }));
        const db = makeDb({ rpc: rpc as never });
        await processClaimedJob(db as never, { "test.kind": async () => {} }, JOB());
        expect(rpc).not.toHaveBeenCalled();
    });

    it("stops renewing when the handler throws", async () => {
        vi.useFakeTimers();
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            const rpc = vi.fn(async () => ({ data: true, error: null }));
            const db = makeDb({ rpc: rpc as never });
            let fail!: (error: Error) => void;
            const failed = new Promise<void>((_, reject) => (fail = reject));
            const run = processClaimedJob(db as never, { "test.kind": () => failed }, JOB());
            await vi.advanceTimersByTimeAsync(2 * 60_000);
            fail(new Error("boom"));
            await run;
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(renewals(rpc)).toHaveLength(2);
            expect(db.updates[0].payload).toMatchObject({ status: "pending" });
        } finally {
            consoleError.mockRestore();
            vi.useRealTimers();
        }
    });

    // A renewal that reaches a row already marked done is answered "no", and
    // would be logged as a claim that was lost.
    it.each([
        ["resolves", { status: "done" }, async () => {}],
        ["throws", { status: "pending" }, async () => { throw new Error("boom"); }],
    ])("does not renew while the outcome of a handler that %s is being written", async (_how, outcome, handler) => {
        vi.useFakeTimers();
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            const rpc = vi.fn(async () => ({ data: true, error: null }));
            const db = makeDb({ rpc: rpc as never });
            // Every outcome write takes three minutes to be answered.
            const from = db.from.bind(db);
            const written = new Promise((resolve) => setTimeout(resolve, 3 * 60_000));
            db.from = ((table: string) => {
                const builder = from(table) as { then: (...args: unknown[]) => unknown };
                const then = builder.then.bind(builder);
                builder.then = (...args) => written.then(() => then(...args));
                return builder;
            }) as never;
            const run = processClaimedJob(db as never, { "test.kind": handler }, JOB());
            await vi.advanceTimersByTimeAsync(3 * 60_000);
            await run;
            expect(db.updates[0].payload).toMatchObject(outcome);
            expect(renewals(rpc)).toHaveLength(0);
        } finally {
            consoleError.mockRestore();
            vi.useRealTimers();
        }
    });

    it("leaves no timer behind for a job no handler ran for", async () => {
        vi.useFakeTimers();
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            const db = makeDb({ rpc: vi.fn(async () => ({ data: true, error: null })) as never });
            await processClaimedJob(db as never, {}, JOB({ kind: "unknown.kind" }));
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            consoleError.mockRestore();
            vi.useRealTimers();
        }
    });

    it("stops renewing once the database says the claim no longer owns the row", async () => {
        vi.useFakeTimers();
        const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const rpc = vi.fn(async () => ({ data: false, error: null }));
            const db = makeDb({ rpc: rpc as never });
            const { handler, finish } = longJob();
            const run = processClaimedJob(db as never, { "test.kind": handler }, JOB());
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            expect(renewals(rpc)).toHaveLength(1);
            expect(consoleWarn.mock.calls).toEqual([
                [
                    "[dbq] job claim no longer owns its row; no longer renewing",
                    { id: "job-1", kind: "test.kind" },
                ],
            ]);
            // The handler is not interrupted, and its write stays fenced.
            finish();
            await run;
            expect(db.updates[0].filters).toMatchObject({ attempts: 1, claimed_at: "2026-08-21T00:00:01Z" });
        } finally {
            consoleWarn.mockRestore();
            vi.useRealTimers();
        }
    });

    it("keeps asking after a renewal fails or throws: no answer is not a lost lease", async () => {
        vi.useFakeTimers();
        const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const rpc = vi
                .fn<() => Promise<{ data: unknown; error: unknown }>>()
                .mockResolvedValueOnce({ data: null, error: { code: "PGRST002", message: "" } })
                .mockRejectedValueOnce(new TypeError("fetch failed"))
                .mockResolvedValue({ data: true, error: null });
            const db = makeDb({ rpc: rpc as never });
            const { handler, finish } = longJob();
            const run = processClaimedJob(db as never, { "test.kind": handler }, JOB());
            await vi.advanceTimersByTimeAsync(4 * 60_000);
            expect(renewals(rpc)).toHaveLength(4);
            finish();
            await run;
            expect(db.updates[0].payload).toMatchObject({ status: "done" });
        } finally {
            consoleWarn.mockRestore();
            vi.useRealTimers();
        }
    });

    // A connection that goes silent leaves a renewal unanswered for minutes.
    // Waiting for it would let the lease lapse on one lost packet.
    it("does not let an unanswered renewal hold up the next ones", async () => {
        vi.useFakeTimers();
        const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const answers: Array<(value: { data: unknown; error: null }) => void> = [];
            const rpc = vi.fn(
                () => new Promise<{ data: unknown; error: null }>((resolve) => answers.push(resolve)),
            );
            const db = makeDb({ rpc: rpc as never });
            const { handler, finish } = longJob();
            const run = processClaimedJob(db as never, { "test.kind": handler }, JOB());
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            expect(renewals(rpc)).toHaveLength(5);
            finish();
            await run;
            // Answers that arrive after the job is over change nothing, a
            // "no" included: the row is finished, not taken.
            answers.forEach((answer, i) => answer({ data: i % 2 === 0, error: null }));
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            expect(renewals(rpc)).toHaveLength(5);
            expect(db.updates).toHaveLength(1);
            expect(consoleWarn).not.toHaveBeenCalled();
        } finally {
            consoleWarn.mockRestore();
            vi.useRealTimers();
        }
    });

    // A renewal proves the process is alive, not that the handler is getting
    // anywhere. A wedged handler must not hold its job for ever, and before
    // renewals existed another claim took it after ten minutes.
    it("stops vouching for a handler after a quarter of an hour", async () => {
        vi.useFakeTimers();
        const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const rpc = vi.fn(async () => ({ data: true, error: null }));
            const db = makeDb({ rpc: rpc as never });
            const { handler, finish } = longJob();
            const run = processClaimedJob(db as never, { "test.kind": handler }, JOB());
            await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
            // Fourteen minutes of renewals; the fifteenth tick gives up.
            expect(renewals(rpc)).toHaveLength(14);
            expect(consoleWarn).toHaveBeenCalledWith(
                "[dbq] job outlived its lease; no longer renewing",
                expect.objectContaining({ id: "job-1", kind: "test.kind" }),
            );
            // The handler is not interrupted, and its write stays fenced.
            finish();
            await run;
            expect(db.updates[0].filters).toMatchObject({ attempts: 1, claimed_at: "2026-08-21T00:00:01Z" });
        } finally {
            consoleWarn.mockRestore();
            vi.useRealTimers();
        }
    });

    it.each(["account.delete", "export.build", "playbook.import", "playbook.review"])(
        "vouches for %s, which is built to run long, for an hour",
        async (kind) => {
            vi.useFakeTimers();
            const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
            try {
                const rpc = vi.fn(async () => ({ data: true, error: null }));
                const db = makeDb({ rpc: rpc as never });
                const { handler, finish } = longJob();
                const run = processClaimedJob(db as never, { [kind]: handler }, JOB({ kind }));
                await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
                expect(renewals(rpc)).toHaveLength(59);
                finish();
                await run;
            } finally {
                consoleWarn.mockRestore();
                vi.useRealTimers();
            }
        },
    );

    it("has no lease to renew for a job that was not claimed from the table", async () => {
        vi.useFakeTimers();
        try {
            const rpc = vi.fn(async () => ({ data: true, error: null }));
            const db = makeDb({ rpc: rpc as never });
            const { handler, finish } = longJob();
            const run = processClaimedJob(db as never, { "test.kind": handler }, JOB({ claimed_at: null }));
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            expect(rpc).not.toHaveBeenCalled();
            finish();
            await run;
        } finally {
            vi.useRealTimers();
        }
    });

    it("renews for jobs run through the pool, at the pool's interval", async () => {
        vi.useFakeTimers();
        try {
            const { handler, finish } = longJob();
            const rpc = vi.fn(async (name: string) =>
                name === "claim_db_jobs"
                    ? { data: rpc.mock.calls.length === 1 ? [JOB()] : [], error: null }
                    : { data: true, error: null },
            );
            const db = makeDb({ rpc: rpc as never });
            const pool = createDbJobPool(db as never, { "test.kind": handler }, {}, {
                claimGate: createDbJobClaimGate(),
                leaseRenewMs: 1_000,
            });
            await pool.fill();
            await vi.advanceTimersByTimeAsync(3_000);
            expect(renewals(rpc)).toHaveLength(3);
            finish();
            await pool.drain();
        } finally {
            vi.useRealTimers();
        }
    });
});
