// How the DB-queue runner reports to Sentry: one report per failure class
// for a claim that fails every tick, the PostgREST code on the reported
// error, and console lines the console bridge can recognise as already
// reported (MIKE-BACKEND-P, -3, -G).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ reportError: vi.fn() }));

vi.mock("../../supabase", () => ({ createServerSupabase: vi.fn() }));
vi.mock("../../storage", () => ({ deleteFile: vi.fn() }));
vi.mock("../../observability/sentry", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../observability/sentry")>();
    // Pass through: the real reportError marks the object as reported,
    // which is what the console-bridge dedupe below depends on.
    mocks.reportError.mockImplementation(actual.reportError);
    return { ...actual, reportError: mocks.reportError };
});

import { scrubEvent } from "../../observability/sentry";
import { diagnosticErrorTags } from "../../observability/sentryPrivacy";
import { resetSchemaOutOfDateReportsForTests } from "../../schemaOutOfDate";
import { createDbJobClaimGate, createDbJobPool, NonRetryableJobError, processClaimedJob } from "../runner";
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

import { DbJobDeferredError, type DbJob } from "../types";

const MISSING_RPC = {
    code: "PGRST202",
    message:
        "Could not find the function public.claim_db_jobs(p_limit, p_stale_seconds) in the schema cache",
    details: null,
    hint: null,
};

function makeDb(rpc: () => Promise<{ data: unknown; error: unknown }>) {
    const builder: Record<string, unknown> = {};
    for (const method of ["update", "delete", "select", "eq", "neq", "lt", "limit"]) {
        builder[method] = () => builder;
    }
    builder.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: null, error: null }).then(resolve);
    return { from: () => builder, rpc };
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

/** What the console bridge would hand scrubEvent for a console.error call. */
function bridged(args: unknown[]) {
    return scrubEvent(
        { logger: "console", message: String(args[0]) } as Parameters<
            typeof scrubEvent
        >[0],
        { captureContext: { extra: { arguments: args } } },
    );
}

function claimReports() {
    return mocks.reportError.mock.calls.filter(
        ([, context]) =>
            (context as { tags?: { stage?: string } } | undefined)?.tags?.stage ===
            "claim",
    );
}

type ConsoleSpy = ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
let consoleError: ConsoleSpy;
let consoleWarn: ConsoleSpy;
let consoleLog: ConsoleSpy;

beforeEach(() => {
    mocks.reportError.mockClear();
    consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {}) as unknown as ConsoleSpy;
    consoleWarn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => {}) as unknown as ConsoleSpy;
    consoleLog = vi
        .spyOn(console, "log")
        .mockImplementation(() => {}) as unknown as ConsoleSpy;
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("job pool claim failure reporting", () => {
    it("reports the PostgREST code (PGRST202) instead of a code-less re-wrapped message", async () => {
        const db = makeDb(async () => ({ data: null, error: MISSING_RPC }));
        await claimAndRun(db, {});

        expect(claimReports()).toHaveLength(1);
        const reported = claimReports()[0][0];
        expect(reported).toBeInstanceOf(Error);
        expect(diagnosticErrorTags(reported).failure_code).toBe("PGRST202");
        // The dependency's free text never becomes the error's own message.
        expect((reported as Error).message).not.toContain("claim_db_jobs");
    });

    it("logs the reported Error object, so the console bridge drops its copy", async () => {
        const db = makeDb(async () => ({ data: null, error: MISSING_RPC }));
        await claimAndRun(db, {});

        const logged = consoleError.mock.calls.find(
            ([label]) => label === "[dbq] claim failed",
        );
        expect(logged).toBeDefined();
        expect(bridged(logged!)).toBeNull();
    });

    it("reports a claim that fails every tick once, then stays quiet and backs off", async () => {
        vi.useFakeTimers();
        const gate = createDbJobClaimGate();
        const db = makeDb(async () => ({ data: null, error: MISSING_RPC }));

        let ticks = 0;
        // Drive the loop the way startDbJobRunner does: an interval that
        // skips while the gate says to wait. 10 minutes at the 5 s cadence.
        for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += 5_000) {
            if (gate.ready()) {
                ticks += 1;
                await claimAndRun(db, {}, {}, gate);
            }
            await vi.advanceTimersByTimeAsync(5_000);
        }

        expect(claimReports()).toHaveLength(1);
        expect(consoleError.mock.calls.filter(([l]) => l === "[dbq] claim failed")).toHaveLength(1);
        // Backed off to the 60 s ceiling instead of 120 claims in 10 minutes.
        expect(ticks).toBeLessThan(20);
        // A compact count line, at most once a minute.
        const lines = consoleWarn.mock.calls.filter(([m]) =>
            String(m).startsWith("[dbq] claim still failing (Error:PGRST202)"),
        );
        expect(lines.length).toBeGreaterThan(0);
        expect(lines.length).toBeLessThanOrEqual(10);
    });

    it("reports again when the failure class changes, but not when a reported class flaps back", async () => {
        vi.useFakeTimers();
        const gate = createDbJobClaimGate();
        let error: unknown = MISSING_RPC;
        // The pool honours the gate's backoff, so each claim here waits out
        // the longest backoff first, as the poll interval eventually would.
        const tick = async () => {
            await vi.advanceTimersByTimeAsync(61_000);
            await claimAndRun(db, {}, {}, gate);
        };
        const db = makeDb(async () => ({ data: error ? null : [], error }));

        await tick();
        await tick();
        expect(claimReports()).toHaveLength(1);

        error = { code: "ECONNREFUSED", message: "connect ECONNREFUSED" };
        await tick();
        expect(claimReports()).toHaveLength(2);

        error = null;
        await tick();
        expect(consoleLog).toHaveBeenCalledWith(
            expect.stringContaining("[dbq] claim recovered after 3 consecutive failure(s)"),
        );

        // The same class minutes after it was reported is a flap, not news
        // (MIKE-BACKEND-M): one log line, no second event.
        error = { code: "ECONNREFUSED", message: "connect ECONNREFUSED" };
        await tick();
        expect(claimReports()).toHaveLength(2);
        expect(consoleWarn).toHaveBeenCalledWith(
            expect.stringMatching(/^\[dbq\] claim failing again \(dependency_unreachable\)/),
        );

        // A class not reported within the window is still news.
        error = null;
        await tick();
        error = { code: "40P01", message: "deadlock detected" };
        await tick();
        expect(claimReports()).toHaveLength(3);
    });
});

describe("processClaimedJob console lines", () => {
    it("logs a failed job with the reported Error, so the bridge files no duplicate (MIKE-BACKEND-G)", async () => {
        const db = makeDb(async () => ({ data: [], error: null }));
        await processClaimedJob(db as never, {
            "test.kind": async () => {
                throw new Error("Memory curator scope failed");
            },
        }, JOB());

        expect(mocks.reportError).toHaveBeenCalledTimes(1);
        const logged = consoleError.mock.calls.find(
            ([label]) => label === "[dbq] job failed; will retry",
        );
        expect(logged).toBeDefined();
        expect(bridged(logged!)).toBeNull();
    });

    it("gives a job rejected with a PostgREST object a code-carrying Error", async () => {
        const db = makeDb(async () => ({ data: [], error: null }));
        await processClaimedJob(db as never, {
            "test.kind": async () => {
                throw { code: "42P01", message: 'relation "x" does not exist' };
            },
        }, JOB());

        const reported = mocks.reportError.mock.calls[0][0];
        expect(reported).toBeInstanceOf(Error);
        expect(diagnosticErrorTags(reported).failure_code).toBe("42P01");
        const logged = consoleError.mock.calls.find(
            ([label]) => label === "[dbq] job failed; will retry",
        );
        expect(bridged(logged!)).toBeNull();
    });

    it("logs an unknown kind with the reported Error", async () => {
        const db = makeDb(async () => ({ data: [], error: null }));
        await processClaimedJob(db as never, {}, JOB({ kind: "nope.kind" }));

        const logged = consoleError.mock.calls.find(
            ([label]) => label === "[dbq] unknown job kind",
        );
        expect(bridged(logged!)).toBeNull();
    });

    it("fails a job its handler marks unreported at once, and sends nothing", async () => {
        // A provider rejecting the user's own key (MIKE-BACKEND-1W): the job
        // ends, and neither a report nor an error-level log line is filed.
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const db = makeDb(async () => ({ data: [], error: null }));
        await processClaimedJob(db as never, {
            "test.kind": async () => {
                throw new NonRetryableJobError("provider refused", { reportLevel: null });
            },
        }, JOB({ attempts: 1, max_attempts: 20 }));

        expect(mocks.reportError).not.toHaveBeenCalled();
        expect(consoleError).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
            "[dbq] job permanently failed",
            expect.objectContaining({ id: "job-1" }),
        );
        warn.mockRestore();
    });

    it("never logs a deferral at error level (the console bridge would file it)", async () => {
        const db = makeDb(async () => ({ data: [], error: null }));
        await processClaimedJob(db as never, {
            "test.kind": async () => {
                throw new DbJobDeferredError(
                    new Date(Date.now() + 60_000).toISOString(),
                    "memory_quiet_period",
                );
            },
        }, JOB());

        expect(mocks.reportError).not.toHaveBeenCalled();
        expect(consoleError).not.toHaveBeenCalled();
        expect(consoleLog).toHaveBeenCalledWith(
            "[dbq] job deferred",
            expect.objectContaining({ id: "job-1" }),
        );
    });
});

// A lease renewal runs once a minute for every job still executing, so a
// database that is away, or one behind this build, fails it identically over
// and over. Neither may cost more than one event, and neither is the job's
// failure: the handler keeps running and its outcome is still recorded.
describe("job lease renewal failure reporting", () => {
    function leaseReports() {
        return mocks.reportError.mock.calls.filter(
            ([, context]) =>
                (context as { tags?: { stage?: string } } | undefined)?.tags?.stage ===
                "lease",
        );
    }
    /** Run one job for `minutes` of renewals answered by `rpc`, then finish it. */
    async function runFor(
        minutes: number,
        rpc: () => Promise<{ data: unknown; error: unknown }>,
        over: Partial<DbJob> = {},
    ) {
        vi.useFakeTimers();
        let finish!: () => void;
        const working = new Promise<void>((resolve) => (finish = resolve));
        const job = JOB(over);
        const run = processClaimedJob(db(rpc) as never, { [job.kind]: () => working }, job);
        await vi.advanceTimersByTimeAsync(minutes * 60_000);
        finish();
        await run;
    }
    const db = makeDb;

    it("reports failing renewals once per attempt, as a warning with the first failure's code", async () => {
        const failures = [
            { code: "57014", message: "canceling statement due to statement timeout", details: null, hint: null },
            { code: "57P01", message: "terminating connection due to administrator command", details: null, hint: null },
            null,
        ];
        let call = 0;
        // Failing, failing differently, recovering, and round again.
        await runFor(12, async () => {
            const error = failures[call++ % failures.length];
            return { data: error ? null : true, error };
        });

        expect(call).toBe(12);
        expect(leaseReports()).toHaveLength(1);
        const [reported, context] = leaseReports()[0];
        expect(reported).toBeInstanceOf(Error);
        expect(diagnosticErrorTags(reported).failure_code).toBe("57014");
        expect(context).toMatchObject({ level: "warning", tags: { component: "dbq" } });
        // An install without Sentry learns it from the log.
        expect(consoleWarn.mock.calls).toEqual([
            ["[dbq] lease renewal failed; will try again", reported],
        ]);
        // The job itself did not fail: nothing else was reported.
        expect(mocks.reportError).toHaveBeenCalledTimes(1);
        expect(consoleError).not.toHaveBeenCalled();
    });

    // A connection that goes silent fails its renewal minutes later, when the
    // job it was vouching for may long since be done.
    it("says nothing about a renewal that fails after its job is over", async () => {
        const silent: Array<(reason: Error) => void> = [];
        await runFor(3, () => new Promise((_, reject) => silent.push(reject)));
        expect(silent).toHaveLength(3);
        silent.forEach((reject) => reject(new TypeError("fetch failed")));
        await vi.advanceTimersByTimeAsync(0);

        expect(mocks.reportError).not.toHaveBeenCalled();
        expect(consoleWarn).not.toHaveBeenCalled();
    });

    it("reports again for a later job whose renewals fail the same way", async () => {
        const failing = async () => ({
            data: null,
            error: { code: "57014", message: "canceling statement due to statement timeout", details: null, hint: null },
        });
        await runFor(3, failing);
        await runFor(3, failing);
        expect(leaseReports()).toHaveLength(2);
    });

    // Its outcome is fenced off the row and the claim that took over records
    // its own, so there is nothing here for an operator to act on.
    it("logs a claim that no longer owns its row, and does not report it", async () => {
        await runFor(5, async () => ({ data: false, error: null }));

        expect(mocks.reportError).not.toHaveBeenCalled();
        expect(consoleWarn.mock.calls).toEqual([
            [
                "[dbq] job claim no longer owns its row; no longer renewing",
                { id: "job-1", kind: "test.kind" },
            ],
        ]);
    });

    // The runner knows another claim follows and that this handler may still
    // be running then: a wedged handler, or a kind that needs a longer lease.
    it("reports a handler that outlives its lease once, as a warning naming the kind", async () => {
        await runFor(40, async () => ({ data: true, error: null }));

        expect(leaseReports()).toHaveLength(1);
        const [reported, context] = leaseReports()[0];
        expect((reported as { kind?: string }).kind).toBe("dbq.lease_expired");
        expect(context).toMatchObject({
            level: "warning",
            tags: { component: "dbq", stage: "lease", job_kind: "test.kind" },
            extra: { job_id: "job-1" },
        });
        expect(mocks.reportError).toHaveBeenCalledTimes(1);
        expect(consoleError).not.toHaveBeenCalled();
    });

    it("files one schema-out-of-date event, however many jobs run, for a database without the renewal function", async () => {
        resetSchemaOutOfDateReportsForTests();
        const missing = async () => ({
            data: null,
            error: {
                code: "PGRST202",
                message: "Could not find the function public.renew_db_job_lease(p_attempts, p_claimed_at, p_id) in the schema cache",
                details: null,
                hint: null,
            },
        });
        await runFor(5, missing);
        await runFor(5, missing, { id: "job-2", kind: "test.other-kind" });

        expect(leaseReports()).toHaveLength(1);
        const [reported] = leaseReports()[0];
        expect((reported as { kind?: string }).kind).toBe("schema_out_of_date");
        expect(diagnosticErrorTags(reported).failure_code).toBe("PGRST202");
        expect(consoleWarn).toHaveBeenCalledWith(
            expect.stringContaining("[schema-out-of-date] dbq.lease"),
        );
        expect(consoleError).not.toHaveBeenCalled();
    });
});
