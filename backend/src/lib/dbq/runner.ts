// The DB-queue runner: polls public.db_jobs, executes handlers, applies the
// retry/backoff state machine, and sweeps old rows.
//
// Runs BY DEFAULT in every deployment — the whole point of this queue is
// durability without new infrastructure, so unlike the Redis workers there is
// no opt-in flag; DB_JOBS_ENABLED=false exists only as an operational escape
// hatch — and it is honored on BOTH sides. The runner stops, and producers
// stop acknowledging work nothing will run: account deletion falls back to
// the inline cascade, async exports answer 503. "Enqueue anyway and let it
// wait" was the old reading, and it let a 204 stand for an erasure that
// never happened. Split worker topology is WORKERS_MODE=none, not this
// flag. Polling a partial index every few seconds costs one cheap indexed
// query, and FOR UPDATE SKIP LOCKED in the claim RPC makes any number of
// backend replicas partition the work safely.

import { AppError } from "../appError";
import { createServerSupabase } from "../supabase";
import { jobErrorMessage } from "./jobError";
import { runIsolated } from "./jobScope";
import { storedExportFiles } from "./exportJob";
import { deleteFile, listFiles } from "../storage";
import { mapWithConcurrency } from "../concurrency";
import { mutateInBatches } from "../batchedQuery";

/** Object deletes in flight at once, per sweep or cleanup. */
const STORAGE_DELETE_CONCURRENCY = 8;
import { enqueueAppJobDelivery } from "../queue/appJobsQueue";
import { redisEnabled } from "./driver";
import {
    DbJobDeferredError,
    type Db,
    type DbJob,
    type DbJobHandlers,
} from "./types";
import { markErrorHandled, reportError, setOperation } from "../observability/sentry";
import {
    createPollFailureGate,
    type PollFailureGate,
} from "../observability/pollFailureGate";
import { asReportableError, withResponseStatus } from "../httpError";
import { log, tpl } from "../log";
import { reportSchemaOutOfDateOnce } from "../schemaOutOfDate";

/**
 * Poll cadence depends on the driver: with Redis configured, BullMQ delivers
 * jobs instantly and the poller is only a BACKSTOP for lost deliveries, so
 * it idles at 60s; without Redis the poller IS the delivery mechanism and
 * runs every 5s. DB_JOBS_POLL_MS overrides either.
 */
function pollMs(): number {
    const raw = Number(process.env.DB_JOBS_POLL_MS);
    if (Number.isFinite(raw) && raw >= 250) return raw;
    return redisEnabled() ? 60_000 : 5_000;
}
/** Ceiling for the claim interval while every claim keeps failing. */
const CLAIM_MAX_BACKOFF_MS = 60_000;

/**
 * The claim fails identically on every tick while its cause lasts (RPC
 * missing because migrations were not applied, database unreachable). One
 * report per failure class, quiet repeats with a once-a-minute count, and a
 * backed-off poll — reporting every tick filed 1,167 events plus 1,227
 * console duplicates from one worker thread (MIKE-BACKEND-P / -3).
 */
export function createDbJobClaimGate(): PollFailureGate {
    return createPollFailureGate({
        label: "[dbq] claim",
        baseDelayMs: pollMs,
        maxDelayMs: CLAIM_MAX_BACKOFF_MS,
    });
}
const defaultClaimGate = createDbJobClaimGate();

const CLAIM_BATCH = 5;
/**
 * A "running" job is presumed crashed once its claim AND its last lease
 * renewal (see LEASE_RENEW_MS) are both older than this.
 * Exported because a handler that claims sibling rows of its own kind (the
 * document.cleanup coalescer) has to use the same stale threshold this loop
 * does. Those sibling claims are not renewed: only the row the runner
 * dispatched is, so a coalesced run longer than this still has its siblings
 * claimed again (harmless there: the deletes are idempotent and the kind
 * retries until it succeeds).
 */
export const STALE_SECONDS = 600;
/**
 * How often the runner renews the lease on a job whose handler is still
 * executing, so the stale threshold measures a silent worker and not a long
 * job. A tenth of the threshold: a live job reads as crashed only after ten
 * minutes in which no renewal reached the database. A job that finishes
 * within the interval never renews.
 *
 * Without this the claim SQL handed any job older than STALE_SECONDS to a
 * second runner while the first was still working: each finished run's
 * `done` write was fenced out by the next claim, the work ran max_attempts
 * times side by side, and the row was then failed as "worker died mid-run".
 */
const LEASE_RENEW_MS = (STALE_SECONDS * 1000) / 10;
/**
 * A renewal proves the process is alive, not that the handler is getting
 * anywhere. A handler still going after this long is presumed wedged: the
 * runner stops vouching for it and, once the stale threshold has passed
 * since the last renewal, another claim takes the job, as it does for a dead
 * worker, or fails it if this was its last attempt. The same allowance the
 * upload worker gives one of its jobs (UPLOAD_JOB_WALL_CLOCK_MS).
 */
const LEASE_MAX_MS = 15 * 60_000;
/**
 * The kinds whose work is built to run long: a zip of documents fetched one
 * at a time (up to 500 of them, or every file a workspace keeps, which has
 * no limit), the erasure of a whole account, a playbook review or import
 * (the playbook module allows its own attended work the same hour). Another
 * kind that files dbq.lease_expired while it is healthy belongs here too.
 */
const LONG_LEASE_MAX_MS = 60 * 60_000;
const LONG_RUNNING_KINDS = new Set([
    "account.delete",
    "export.build",
    "playbook.import",
    "playbook.review",
]);

/** Lease timing overrides, for tests that cannot wait ten minutes. */
export type DbJobLeaseOptions = {
    leaseRenewMs?: number;
    leaseMaxMs?: number;
};
/** Retention: how long finished rows are kept for inspection. */
const DONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const FAILED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 60 * 1000;
/** Expired export rows read per query, and the per-sweep ceiling (50,000 rows). */
const EXPORT_EXPIRY_BATCH = 100;
const EXPORT_EXPIRY_MAX_BATCHES = 500;
const RETRY_UNTIL_SUCCESS_KINDS = new Set(["storage.cleanup", "document.cleanup"]);

/**
 * Exponential backoff for retries: 30s, 90s, 270s, ... capped at 30 min.
 * `attempts` is the attempt that just failed (claim increments it), so the
 * first retry waits 30s.
 */
export function retryDelayMs(attempts: number): number {
    const base = 30_000 * Math.pow(3, Math.max(0, attempts - 1));
    return Math.min(base, 30 * 60 * 1000);
}

/**
 * Domain cleanup to run when a kind's job fails PERMANENTLY (attempts
 * exhausted). The generic state machine only flips the db_jobs row to
 * "failed" — kinds whose failure must also flip domain state (a document to
 * "error", a row's cells to "error") register a hook here. Hook errors are
 * contained: the row still lands in "failed" for inspection.
 */
export type DbJobFailureHook = (db: Db, job: DbJob) => Promise<void>;


/**
 * "Retrying cannot fix this." A handler throws it when the job is refused by
 * a rule, not defeated by a transient fault — and the state machine skips
 * straight to `failed`, the same way an unknown kind does.
 *
 * The retry budget is for flaky networks and busy databases. Spending 20
 * attempts over hours on a job the domain will refuse identically every time
 * (account deletion for the only owner of an organization that still has
 * members) buries the real reason under a wall of repeats and leaves the
 * user's request in limbo far longer than it needs to be.
 */
export class NonRetryableJobError extends AppError {
    /**
     * How the terminal failure is reported: "error" by default (a refused
     * job is worth knowing about), "warning", or null for a condition the
     * user has already been told about and nothing in Mike can fix (a
     * provider rejecting the user's own key) — logged, never sent.
     */
    readonly reportLevel: "error" | "warning" | null;

    constructor(
        message: string,
        options: { cause?: unknown; reportLevel?: "error" | "warning" | null } = {},
    ) {
        super("dbq.non_retryable", message, { cause: options.cause });
        this.reportLevel = options.reportLevel === undefined ? "error" : options.reportLevel;
    }
}

/**
 * Run one claimed job through its handler and persist the outcome:
 *   handler resolves        -> done (+ optional result)
 *   handler throws, retries -> pending again with run_at pushed back
 *   handler throws, spent   -> failed (terminal, kept for inspection)
 *   handler throws NonRetryableJobError -> failed immediately
 *   unknown kind            -> failed immediately (retrying can't fix it)
 * Exported for unit tests; the poll loop below is just claim + fan-in.
 */
export async function processClaimedJob(
    db: Db,
    handlers: DbJobHandlers,
    job: DbJob,
    failureHooks: Readonly<Record<string, DbJobFailureHook>> = {},
    lease: DbJobLeaseOptions = {},
): Promise<void> {
    // Started out here, before the job's own reporting scope: a renewal that
    // fails is the queue's failure, like a failed claim, and must not be
    // filed under whichever operation the handler names.
    const releaseLease = holdLease(db, job, lease);
    try {
        // Dispatch failures need the same per-job scope as handler failures.
        await runIsolated(() =>
            dispatchClaimedJob(db, handlers, job, failureHooks, releaseLease),
        );
    } finally {
        // For a job no handler ran for: runClaimedJob releases the others.
        releaseLease();
    }
}

/**
 * Renew the lease on this claim. False only when the database says the claim
 * no longer owns the row (re-claimed, deleted or finished). A call that fails
 * says nothing about the claim, and throws.
 */
async function renewLease(db: Db, job: DbJob): Promise<boolean> {
    const { data, error, status } = await db.rpc("renew_db_job_lease", {
        p_id: job.id,
        p_attempts: job.attempts,
        p_claimed_at: job.claimed_at,
    });
    if (error) throw asReportableError(withResponseStatus(error, status));
    return data !== false;
}

/**
 * Keep the claim's lease fresh until the returned function is called.
 * Renewals never touch `claimed_at`, so they cannot disturb the fence below.
 * Each interval sends its own: one that gets no answer (a connection that
 * went silent) does not hold up the next, and a late answer is harmless
 * because every renewal names the claim and stamps the database's clock.
 */
function holdLease(db: Db, job: DbJob, options: DbJobLeaseOptions): () => void {
    // A job that was not claimed from the table has no lease to renew.
    if (!job.claimed_at) return () => {};
    const maxMs =
        options.leaseMaxMs ??
        (LONG_RUNNING_KINDS.has(job.kind) ? LONG_LEASE_MAX_MS : LEASE_MAX_MS);
    const giveUpAt = Date.now() + maxMs;
    const tags = { component: "dbq", stage: "lease" };
    let released = false;
    let failureReported = false;
    const release = () => {
        released = true;
        clearInterval(timer);
    };
    const timer = setInterval(() => {
        if (Date.now() >= giveUpAt) {
            release();
            // Another claim follows once the threshold passes, and this
            // handler may still be running then: either it is wedged, or
            // its kind needs a longer lease than it has.
            reportError(
                new AppError("dbq.lease_expired", "db_jobs handler outlived its lease"),
                {
                    level: "warning",
                    tags: { ...tags, job_kind: job.kind },
                    extra: { job_id: job.id },
                },
            );
            log.warn("dbq", "job outlived its lease; no longer renewing", {
                id: job.id,
                kind: job.kind,
            });
            return;
        }
        renewLease(db, job)
            .then((held) => {
                if (held || released) return;
                release();
                // Logged, not reported: the handler cannot be stopped from
                // here, and its outcome write is fenced, so it cannot land on
                // another claim.
                log.warn("dbq", "job claim no longer owns its row; no longer renewing", {
                    id: job.id,
                    kind: job.kind,
                });
            })
            .catch((err) => {
                // The next interval asks again. Said once per attempt, and
                // not at all when the answer comes after the job is over.
                if (released || failureReported) return;
                failureReported = true;
                const failure = asReportableError(err);
                // A database behind this build has no renewal function: jobs
                // then run on the bare stale threshold, as they did before it
                // existed. One event per process, not one per long job.
                const schemaOutOfDate = reportSchemaOutOfDateOnce(failure, {
                    key: "dbq.lease",
                    tags,
                    consequence:
                        "a job that runs longer than the stale threshold is run again beside itself",
                });
                if (schemaOutOfDate) return;
                reportError(failure, { level: "warning", tags });
                log.warn("dbq", "lease renewal failed; will try again", failure);
            });
    }, options.leaseRenewMs ?? LEASE_RENEW_MS);
    timer.unref();
    return release;
}

async function dispatchClaimedJob(
    db: Db,
    handlers: DbJobHandlers,
    job: DbJob,
    failureHooks: Readonly<Record<string, DbJobFailureHook>>,
    releaseLease: () => void,
): Promise<void> {
    /**
     * FENCING TOKEN. Every write below is addressed to "the job as THIS claim
     * left it", not merely to the row id.
     *
     * A job whose worker went quiet past the stale threshold is reclaimed —
     * that is the crash-recovery design, and it is also how two live runners
     * end up holding the same job. The zombie is not necessarily dead: a paused
     * VM, a long GC, a wedged network call can all come back. When it does, an
     * `.eq("id", job.id)` write lands on top of whatever the current claimant
     * has since done — marking `done` a job that is running right now, or
     * dragging a finished job back to `pending` and running it a second time.
     *
     * `claimed_at` and `attempts` are both set by the claim, so together they
     * name one specific claim of one specific row; with `status = 'running'`
     * they let exactly one claimant finalize.
     */
    const fence = <T extends { eq(column: string, value: unknown): T }>(
        query: T,
    ): T =>
        query
            .eq("id", job.id)
            .eq("status", "running")
            .eq("attempts", job.attempts)
            .eq("claimed_at", job.claimed_at);

    const retryUntilSuccess = RETRY_UNTIL_SUCCESS_KINDS.has(job.kind);
    const handler = handlers[job.kind];
    if (!handler) setOperation("jobs.dispatch");
    if (!handler && !retryUntilSuccess) {
        await fence(
            db.from("db_jobs").update({
                status: "failed",
                finished_at: new Date().toISOString(),
                last_error: `unknown job kind: ${job.kind}`,
            }),
        );
        const unknownKind = new AppError("dbq.unknown_job_kind", `Unknown db_jobs kind: ${job.kind}`);
        reportError(unknownKind, {
            tags: { component: "dbq", job_kind: job.kind },
            extra: { job_id: job.id },
            fingerprint: ["dbq-unknown-kind", job.kind],
        });
        // Carry the reported object so the console bridge files no duplicate.
        console.error("[dbq] unknown job kind", {
            id: job.id,
            kind: job.kind,
            error: unknownKind,
        });
        return;
    }

    await runClaimedJob(db, handler, job, fence, retryUntilSuccess, failureHooks, releaseLease);
}

async function runClaimedJob(
    db: Db,
    handler: DbJobHandlers[string] | undefined,
    job: DbJob,
    fence: <T extends { eq(column: string, value: unknown): T }>(query: T) => T,
    retryUntilSuccess: boolean,
    failureHooks: Readonly<Record<string, DbJobFailureHook>>,
    releaseLease: () => void,
): Promise<void> {
    try {
        if (!handler) throw new AppError("dbq.unknown_job_kind", `unknown job kind: ${job.kind}`);
        // The lease lasts as long as the handler is executing. Given up only
        // once the outcome is written, a renewal could reach a finished row
        // and report a claim that was never lost.
        let result: Awaited<ReturnType<typeof handler>>;
        try {
            result = await handler(db, job);
        } finally {
            releaseLease();
        }
        await fence(
            db.from("db_jobs").update({
                status: "done",
                finished_at: new Date().toISOString(),
                last_error: null,
                ...(result ? { result } : {}),
            }),
        );
    } catch (err) {
        const message = jobErrorMessage(err);
        // Destructive memory operations remove version metadata only after a
        // cleanup job owns the object path. That job is the last durable
        // pointer, so storage cleanup must retry until success rather than
        // becoming a finite-attempt failed row that a later sweep can erase.
        // A NonRetryableJobError is the handler saying the job can never
        // succeed, which wins over both the retry budget and retry-until-success.
        const deferred = err instanceof DbJobDeferredError;
        const spent =
            err instanceof NonRetryableJobError ||
            (!deferred &&
                job.attempts >= job.max_attempts &&
                !retryUntilSuccess);
        const deferredAt = deferred ? Date.parse(err.runAt) : Number.NaN;
        const delayMs = deferred
            ? Math.max(
                  1_000,
                  (Number.isFinite(deferredAt) ? deferredAt : Date.now() + 60_000) -
                      Date.now(),
              )
            : retryDelayMs(job.attempts);
        await fence(
            db.from("db_jobs").update(
                spent
                    ? {
                          status: "failed",
                          finished_at: new Date().toISOString(),
                          last_error: message,
                      }
                      : {
                          status: "pending",
                          run_at: deferred && Number.isFinite(deferredAt)
                              ? new Date(deferredAt).toISOString()
                              : new Date(Date.now() + delayMs).toISOString(),
                          last_error: message,
                          ...(deferred
                              ? { attempts: Math.max(0, job.attempts - 1) }
                              : {}),
                          ...(retryUntilSuccess
                              ? { max_attempts: 2_147_483_647 }
                              : {}),
                      },
            ),
        );
        if (spent) {
            const hook = failureHooks[job.kind];
            if (hook) {
                try {
                    await hook(db, job);
                } catch (hookErr) {
                    reportError(hookErr, {
                        tags: { component: "dbq", job_kind: job.kind, stage: "failure-hook" },
                        extra: { job_id: job.id },
                    });
                    console.error("[dbq] failure hook crashed", {
                        id: job.id,
                        kind: job.kind,
                        hookErr,
                    });
                }
            }
        } else if (redisEnabled()) {
            // Redeliver the retry at its backoff time so it doesn't wait for
            // the (slow, backstop-cadence) poller. Best-effort — the poller
            // covers a failed redelivery.
            try {
                await enqueueAppJobDelivery(job.id, {
                    delayMs,
                    attempt: job.attempts,
                });
            } catch (redeliverErr) {
                console.error(
                    "[dbq] retry redelivery failed; poll backstop will run it:",
                    redeliverErr instanceof Error
                        ? redeliverErr.message
                        : redeliverErr,
                );
            }
        }
        // Every failed attempt is reported — a bug shows up on attempt one,
        // not after the backoff ladder has burned an hour. Retryable attempts
        // are warnings; the terminal failure is the error, and both group per
        // job kind so one bad handler is one issue with a hit count. A
        // deferral is the handler asking to run later, not a failure, so it
        // is logged but never reported.
        // A handler can reject with a PostgREST plain object: give it a stack
        // and keep its code on the cause chain (failure_code), as the claim
        // path does. Errors pass through unchanged.
        const reportable = asReportableError(err, processClaimedJob);
        // A handler may say its terminal failure is quieter than an error,
        // or not worth sending at all (NonRetryableJobError.reportLevel).
        const level =
            err instanceof NonRetryableJobError
                ? err.reportLevel
                : spent
                  ? "error"
                  : "warning";
        if (!deferred && level === null) {
            markErrorHandled(reportable);
        } else if (!deferred && level !== null) {
            reportError(reportable, {
                level,
                tags: {
                    component: "dbq",
                    job_kind: job.kind,
                    attempt: job.attempts,
                    max_attempts: job.max_attempts,
                    terminal: spent,
                },
                extra: { job_id: job.id, dedupe_key: job.dedupe_key ?? null },
            });
        }
        const summary = { id: job.id, kind: job.kind, attempts: job.attempts, message };
        if (deferred) {
            // Not a failure, and not reported: console.error would reach
            // Sentry through the console bridge as an error event.
            // Printed only: the central logger would forward it with SENTRY_LOGS=on.
            console.log("[dbq] job deferred", summary);
        } else if (level === null) {
            // Deliberately unreported; console.warn is not forwarded either.
            console.warn("[dbq] job permanently failed", summary);
        } else {
            // The reported Error rides along so the console bridge recognises
            // it and files no second, context-free "Failure in application"
            // issue (MIKE-BACKEND-G mirrored MIKE-BACKEND-F 1:1).
            console.error(
                spent
                    ? "[dbq] job permanently failed"
                    : "[dbq] job failed; will retry",
                { ...summary, error: reportable },
            );
        }
    }
}

/** Claim up to `limit` runnable jobs; a failed claim is gated and yields none. */
async function claimDbJobs(
    db: Db,
    limit: number,
    claimGate: PollFailureGate,
): Promise<DbJob[]> {
    const { data, error, status } = await db.rpc("claim_db_jobs", {
        p_limit: limit,
        p_stale_seconds: STALE_SECONDS,
    });
    if (error) {
        // Table/function missing (migration not applied yet) or transient DB
        // trouble: log and try again later — never crash the server.
        //
        // asReportableError keeps the PostgREST object as the cause, so its
        // `code` (PGRST202 = RPC missing) reaches failure_code and the issue
        // title says why; re-wrapping `error.message` in a new Error lost it.
        const failure = asReportableError(withResponseStatus(error, status), claimDbJobs);
        if (claimGate.failure(failure).report) {
            reportError(failure, {
                tags: { component: "dbq", stage: "claim" },
                fingerprint: ["dbq-claim-failed"],
            });
            // The Error object, not a string: the console bridge dedupes a
            // reported object, a message string it files as a new event.
            console.error("[dbq] claim failed", failure);
        }
        return [];
    }
    claimGate.success();
    return (data ?? []) as DbJob[];
}

export type DbJobPool = {
    /** Claim jobs for every free slot (no-op while a claim is in flight). */
    fill(): Promise<void>;
    /** Jobs currently executing. */
    readonly running: number;
    /** Stop refilling and wait for the claim and every running job. */
    drain(): Promise<void>;
};

/**
 * A fixed number of job slots. The old loop claimed a batch and awaited the
 * whole batch before the next claim, so one three-minute extraction held
 * four idle slots hostage and throughput collapsed to `CLAIM_BATCH` jobs per
 * slowest job. Here each finished job frees its slot and immediately asks
 * for more work, so a slow job only ever occupies its own slot. Concurrency
 * is still capped at `capacity` per process, as before.
 */
export function createDbJobPool(
    db: Db,
    handlers: DbJobHandlers,
    failureHooks: Readonly<Record<string, DbJobFailureHook>> = {},
    opts: { capacity?: number; claimGate?: PollFailureGate } & DbJobLeaseOptions = {},
): DbJobPool {
    const capacity = opts.capacity ?? CLAIM_BATCH;
    const claimGate = opts.claimGate ?? defaultClaimGate;
    const running = new Set<Promise<void>>();
    let claiming: Promise<void> | null = null;
    let stopped = false;

    const fill = (): Promise<void> => {
        if (claiming) return claiming;
        const free = capacity - running.size;
        if (stopped || free <= 0 || !claimGate.ready()) return Promise.resolve();
        claiming = (async () => {
            let jobs: DbJob[];
            try {
                jobs = await claimDbJobs(db, free, claimGate);
            } catch (err) {
                // fill() is also called fire-and-forget from a finishing
                // job, so it must never reject.
                reportError(err, { tags: { component: "dbq", stage: "tick" } });
                console.error("[dbq] tick failed", err);
                return;
            }
            for (const job of jobs) {
                // processClaimedJob contains its own failures; the catch is
                // defence so one unexpected rejection cannot leak a slot.
                const run: Promise<void> = processClaimedJob(db, handlers, job, failureHooks, opts)
                    .catch((err) => {
                        console.error("[dbq] job crashed outside its handler", err);
                    })
                    .finally(() => {
                        running.delete(run);
                        void fill();
                    });
                running.add(run);
            }
        })().finally(() => {
            claiming = null;
        });
        return claiming;
    };

    return {
        fill,
        get running() {
            return running.size;
        },
        async drain() {
            stopped = true;
            if (claiming) await claiming;
            await Promise.allSettled([...running]);
        },
    };
}

/**
 * Retention sweep. Export artifacts get their storage objects removed before
 * the row goes (the row is the only pointer to the files — deleting it first
 * would leak the objects forever).
 */
export async function runDbJobRetentionSweep(
    db: Db,
    opts?: {
        deleteStoredFile?: (path: string) => Promise<void>;
        listStoredFiles?: (prefix: string) => Promise<string[]>;
        exportRetentionMs?: number;
    },
): Promise<void> {
    const deleteStoredFile = opts?.deleteStoredFile ?? deleteFile;
    const listStoredFiles = opts?.listStoredFiles ?? listFiles;
    const exportRetentionMs =
        opts?.exportRetentionMs ?? 24 * 60 * 60 * 1000;

    // 1. Expire export artifacts (their download links stop working here —
    //    documented as a 24h availability window). A failed export can have
    //    left files too, from an attempt that crashed or lost its claim, so
    //    its files go on the same schedule; its row stays for inspection as
    //    long as any failed row does.
    const exportCutoff = new Date(Date.now() - exportRetentionMs).toISOString();
    const failedCutoffMs = Date.now() - FAILED_RETENTION_MS;
    //    Drain the backlog in keyset batches: one capped batch per hourly
    //    sweep fell behind for good once more than 2,400 exports finished
    //    in a day. Rows kept after a failed file delete sort before the
    //    cursor, so a retrying row can never pin the loop.
    let after: string | null = null;
    for (let batch = 0; batch < EXPORT_EXPIRY_MAX_BATCHES; batch++) {
        let query = db
            .from("db_jobs")
            .select("id, status, payload, result, finished_at")
            .eq("kind", "export.build")
            .in("status", ["done", "failed"])
            .lt("finished_at", exportCutoff)
            .order("id", { ascending: true })
            .limit(EXPORT_EXPIRY_BATCH);
        if (after) query = query.gt("id", after);
        const { data: expired } = await query;
        const rows = (expired ?? []) as Pick<DbJob, "id" | "status" | "payload" | "result" | "finished_at">[];
        // Objects are removed a few at a time rather than one after another,
        // and the rows whose object is gone are deleted together.
        const removable = await mapWithConcurrency(rows, STORAGE_DELETE_CONCURRENCY, async (row) => {
            try {
                for (const path of await storedExportFiles(row, listStoredFiles)) await deleteStoredFile(path);
            } catch (err) {
                // Keep the row so the next sweep retries the file delete.
                console.error("[dbq] export artifact delete failed", {
                    id: row.id,
                    err,
                });
                return null;
            }
            const kept = row.status === "failed" && Date.parse(row.finished_at ?? "") >= failedCutoffMs;
            return kept ? null : row.id;
        });
        try {
            await mutateInBatches(
                "export row expiry",
                removable.filter((id): id is string => id !== null),
                (ids) => db.from("db_jobs").delete().in("id", ids),
            );
        } catch (err) {
            // As before, a failed row delete leaves the row for the next sweep.
            console.error("[dbq] export row delete failed", { err });
        }
        if (rows.length < EXPORT_EXPIRY_BATCH) break;
        after = rows[rows.length - 1].id;
    }

    // 2. Drop old finished rows — EXCEPT export.build. Step 1 is the only
    //    deleter of finished export rows because it removes the storage
    //    objects before the row: a row it kept after a failed file delete is
    //    retry state, and these generic purges sweeping it at their boundary
    //    would erase the only pointer to the artifact and leak a full copy
    //    of the user's data — the exact leak the docstring above promises
    //    not to commit.
    const doneCutoff = new Date(Date.now() - DONE_RETENTION_MS).toISOString();
    await db
        .from("db_jobs")
        .delete()
        .eq("status", "done")
        .neq("kind", "export.build")
        .lt("finished_at", doneCutoff);
    const failedCutoff = new Date(failedCutoffMs).toISOString();
    await db
        .from("db_jobs")
        .delete()
        .eq("status", "failed")
        .neq("kind", "storage.cleanup")
        .neq("kind", "document.cleanup")
        .neq("kind", "export.build")
        .lt("finished_at", failedCutoff);

    // 3. Curator receipts. memory_consolidation_results rows exist so a
    //    retried memory.consolidate job applies each scope once; they are
    //    useless after the job row itself has been swept, and nothing else
    //    deletes them.
    await db
        .from("memory_consolidation_results")
        .delete()
        .lt("created_at", doneCutoff);
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let pool: DbJobPool | null = null;

export function dbJobsEnabled(): boolean {
    return process.env.DB_JOBS_ENABLED !== "false";
}

/**
 * Start the poll loop (idempotent). Each interval tops up the job pool's
 * free slots; claims never overlap, and a finished job refills its own slot
 * without waiting for the interval.
 */
export function startDbJobRunner(handlers: DbJobHandlers, failureHooks: Readonly<Record<string, DbJobFailureHook>> = {}): void {
    if (!dbJobsEnabled()) {
        log.info("dbq", "disabled via DB_JOBS_ENABLED=false");
        return;
    }
    if (pollTimer) return;
    const db = createServerSupabase();

    const jobPool = createDbJobPool(db, handlers, failureHooks);
    pool = jobPool;
    // While claims keep failing, fill() skips until the backed-off retry
    // time instead of hitting the broken dependency every interval.
    const tick = () => void jobPool.fill();
    pollTimer = setInterval(tick, pollMs());
    pollTimer.unref();
    // First tick shortly after boot so work queued before a restart resumes
    // without waiting a full interval.
    setTimeout(tick, 1_000).unref();

    const sweep = () =>
        void runDbJobRetentionSweep(db).catch((err) => {
            reportError(err, { tags: { component: "dbq", stage: "retention" } });
            console.error("[dbq] retention sweep failed", err);
        });
    sweepTimer = setInterval(sweep, SWEEP_EVERY_MS);
    sweepTimer.unref();
    setTimeout(sweep, 60_000).unref();

    log.info(tpl`[dbq] runner started (poll ${pollMs()}ms, driver ${redisEnabled() ? "redis" : "postgres"})`,
    );
}

/** Stop polling and wait for the in-flight jobs to finish (shutdown path). */
export async function stopDbJobRunner(): Promise<void> {
    if (pollTimer) clearInterval(pollTimer);
    if (sweepTimer) clearInterval(sweepTimer);
    pollTimer = null;
    sweepTimer = null;
    const draining = pool;
    pool = null;
    if (draining) await draining.drain();
}
