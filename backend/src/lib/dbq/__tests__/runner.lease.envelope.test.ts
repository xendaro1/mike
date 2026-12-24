// What leaves the process when a lease renewal fails: the final SDK envelope,
// through the real privacy boundary. A renewal runs on a timer while a
// handler is executing, and a failed one is the queue's failure, as a failed
// claim is: it must not be filed under the operation the handler named, it
// needs a frame that says where it failed, and the database's message never
// leaves.
import { afterEach, expect, it, vi } from "vitest";
import * as Sentry from "@sentry/node";

vi.mock("../../supabase", () => ({ createServerSupabase: vi.fn() }));
vi.mock("../../storage", () => ({ deleteFile: vi.fn() }));

import { resetSentryForTests, scrubEvent, setOperation } from "../../observability/sentry";
import { privacyBoundaryIntegration } from "../../observability/sentryPrivacy";
import { processClaimedJob } from "../runner";
import type { DbJob } from "../types";

const JOB: DbJob = {
    id: "job-1",
    kind: "export.build",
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
};

function sentEvents(): Sentry.Event[] {
    const sent: Sentry.Event[] = [];
    resetSentryForTests("official", { initialized: true });
    Sentry.init({
        dsn: "https://test@sentry.invalid/1",
        defaultIntegrations: false,
        integrations: [Sentry.linkedErrorsIntegration(), privacyBoundaryIntegration()],
        beforeSend: scrubEvent,
        transport: () => ({
            send: async (envelope) => {
                for (const [header, payload] of envelope[1]) {
                    if (header.type === "event") sent.push(payload as Sentry.Event);
                }
                return { statusCode: 200 };
            },
            flush: async () => true,
        }),
    });
    return sent;
}

function dbWhoseRenewals(answer: { data: unknown; error: unknown; status?: number }) {
    const builder: Record<string, unknown> = {};
    for (const method of ["update", "select", "eq"]) builder[method] = () => builder;
    builder.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: null, error: null }).then(resolve);
    return { from: () => builder, rpc: async () => answer };
}

/** A handler that names its operation, as real ones do, and runs for `ms`. */
const handlerFor = (ms: number) => async () => {
    setOperation("documents.extract");
    await new Promise((resolve) => setTimeout(resolve, ms));
};

afterEach(async () => {
    await Sentry.close();
    resetSentryForTests();
    vi.restoreAllMocks();
});

it("files a failed renewal as the queue's failure, with its code and a frame, and nothing private", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent = sentEvents();
    const db = dbWhoseRenewals({
        data: null,
        error: {
            code: "57014",
            message: "canceling statement due to statement timeout PRIVATE_ROW",
            details: "PRIVATE_DETAILS",
            hint: null,
        },
        status: 500,
    });

    await processClaimedJob(db as never, { "export.build": handlerFor(120) }, JOB, {}, {
        leaseRenewMs: 20,
    });
    await Sentry.flush(2000);

    // Several renewals failed while the handler ran; one event says so.
    expect(sent).toHaveLength(1);
    const [event] = sent;
    expect(event.level).toBe("warning");
    expect(event.tags).toMatchObject({ component: "dbq", stage: "lease", failure_code: "57014" });
    expect(event.tags?.operation).toBeUndefined();
    const frames = event.exception?.values?.flatMap((value) => value.stacktrace?.frames ?? []) ?? [];
    expect(frames.some((frame) => frame.filename?.endsWith("src/lib/dbq/runner.ts"))).toBe(true);
    expect(JSON.stringify(sent)).not.toContain("PRIVATE_");
});

// A gateway in front of the database refuses with an empty body, which
// postgrest-js hands back as a message of "": the status is the only clue left.
it("keeps the HTTP status of a renewal that was refused with no code", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent = sentEvents();
    const db = dbWhoseRenewals({ data: null, error: { message: "" }, status: 503 });

    await processClaimedJob(db as never, { "export.build": handlerFor(120) }, JOB, {}, {
        leaseRenewMs: 20,
    });
    await Sentry.flush(2000);

    expect(sent).toHaveLength(1);
    expect(sent[0].tags).toMatchObject({ component: "dbq", stage: "lease", dependency_status: 503 });
});

it("files a handler that outlives its lease once, under the job's kind", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent = sentEvents();
    const db = dbWhoseRenewals({ data: true, error: null });

    await processClaimedJob(db as never, { "export.build": handlerFor(150) }, JOB, {}, {
        leaseRenewMs: 20,
        leaseMaxMs: 50,
    });
    await Sentry.flush(2000);

    expect(sent).toHaveLength(1);
    const [event] = sent;
    expect(event.level).toBe("warning");
    expect(event.tags).toMatchObject({
        component: "dbq",
        stage: "lease",
        error_kind: "dbq.lease_expired",
        job_kind: "export.build",
    });
    expect(event.tags?.operation).toBeUndefined();
});
