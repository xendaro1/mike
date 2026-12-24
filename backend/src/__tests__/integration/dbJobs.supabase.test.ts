import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { processClaimedJob } from "../../lib/dbq/runner";
import type { DbJob } from "../../lib/dbq/types";

// Stack-level test for the DB queue's claim SQL. These are properties of the
// Postgres functions themselves — FOR UPDATE SKIP LOCKED partitioning, stale
// reclaim, and the attempt budget applying to a job that crashed its worker —
// so a mock proves nothing. Gated exactly like stack.supabase.test.ts: run a
// local stack, then export
//   SUPABASE_TEST_URL, SUPABASE_TEST_SERVICE_ROLE_KEY, SUPABASE_TEST_ANON_KEY
const url = process.env.SUPABASE_TEST_URL;
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const anonKey = process.env.SUPABASE_TEST_ANON_KEY;
const maybeDescribe = url && serviceKey ? describe : describe.skip;

/** Stale threshold used by the calls below (seconds). */
const STALE = 600;
const STALE_AGO = new Date(Date.now() - (STALE + 60) * 1000).toISOString();

maybeDescribe("db_jobs claim SQL", () => {
    let db: SupabaseClient;
    const created: string[] = [];

    const insertJob = async (row: Record<string, unknown>) => {
        const { data, error } = await db
            .from("db_jobs")
            .insert({ kind: "stack.test", payload: {}, ...row })
            .select("*")
            .single();
        if (error) throw new Error(error.message);
        created.push(data.id as string);
        return data as Record<string, unknown>;
    };

    const claimBatch = async (limit = 10) => {
        const { data, error } = await db.rpc("claim_db_jobs", {
            p_limit: limit,
            p_stale_seconds: STALE,
        });
        if (error) throw new Error(error.message);
        return (data ?? []) as Record<string, unknown>[];
    };

    const reload = async (id: string) => {
        const { data, error } = await db
            .from("db_jobs")
            .select("*")
            .eq("id", id)
            .single();
        if (error) throw new Error(error.message);
        return data as Record<string, unknown>;
    };

    beforeAll(() => {
        db = createClient(url!, serviceKey!, {
            auth: { persistSession: false, autoRefreshToken: false },
        });
    });

    afterAll(async () => {
        if (created.length)
            await db.from("db_jobs").delete().in("id", created);
    });

    it("claims a due pending job, incrementing attempts and stamping claimed_at", async () => {
        const job = await insertJob({ dedupe_key: `claim-${Date.now()}` });
        const claimed = await claimBatch();
        const mine = claimed.find((j) => j.id === job.id);
        expect(mine).toBeTruthy();
        expect(mine!.status).toBe("running");
        expect(mine!.attempts).toBe(1);
        expect(mine!.claimed_at).not.toBeNull();
        // A second claim does not double-claim it: it is running and fresh.
        const again = await claimBatch();
        expect(again.some((j) => j.id === job.id)).toBe(false);
    });

    it("reclaims a stale running job while attempts remain", async () => {
        const job = await insertJob({
            status: "running",
            claimed_at: STALE_AGO,
            attempts: 1,
            max_attempts: 3,
        });
        const claimed = await claimBatch();
        const mine = claimed.find((j) => j.id === job.id);
        expect(mine).toBeTruthy();
        expect(mine!.attempts).toBe(2);
    });

    // The crash-loop the guard exists to stop: a job that kills its worker
    // never reaches the runner's retry state machine, so before the guard it
    // was reclaimed every stale window forever, taking a worker each time.
    it("does NOT reclaim a stale running job whose attempts are spent", async () => {
        const job = await insertJob({
            status: "running",
            claimed_at: STALE_AGO,
            attempts: 3,
            max_attempts: 3,
        });
        const claimed = await claimBatch();
        expect(claimed.some((j) => j.id === job.id)).toBe(false);
    });

    it("terminally fails an over-budget stale running job", async () => {
        const job = await insertJob({
            status: "running",
            claimed_at: STALE_AGO,
            attempts: 5,
            max_attempts: 5,
        });
        await claimBatch();
        const after = await reload(job.id as string);
        expect(after.status).toBe("failed");
        expect(after.finished_at).not.toBeNull();
        expect(String(after.last_error)).toMatch(/abandoned/);
    });

    it("claim_db_job (single id) applies the same attempt budget", async () => {
        const spent = await insertJob({
            status: "running",
            claimed_at: STALE_AGO,
            attempts: 2,
            max_attempts: 2,
        });
        const live = await insertJob({
            status: "running",
            claimed_at: STALE_AGO,
            attempts: 1,
            max_attempts: 2,
        });

        const spentClaim = await db.rpc("claim_db_job", {
            p_id: spent.id,
            p_stale_seconds: STALE,
        });
        expect(spentClaim.error).toBeNull();
        expect((spentClaim.data ?? []).length).toBe(0);

        const liveClaim = await db.rpc("claim_db_job", {
            p_id: live.id,
            p_stale_seconds: STALE,
        });
        expect(liveClaim.error).toBeNull();
        expect((liveClaim.data ?? []).length).toBe(1);
    });

    // The fencing token the runner writes with. A reclaim moves both values,
    // so the zombie predecessor's terminal write matches nothing.
    it("a reclaim moves the fencing token, so the old claim matches no rows", async () => {
        const job = await insertJob({
            status: "running",
            claimed_at: STALE_AGO,
            attempts: 1,
            max_attempts: 3,
        });
        const [reclaimed] = (await claimBatch()).filter(
            (j) => j.id === job.id,
        );
        expect(reclaimed).toBeTruthy();

        // The zombie finalizes using the token it was handed at ITS claim.
        const zombie = await db
            .from("db_jobs")
            .update({ status: "done", finished_at: new Date().toISOString() })
            .eq("id", job.id)
            .eq("status", "running")
            .eq("attempts", job.attempts)
            .eq("claimed_at", job.claimed_at)
            .select("id");
        expect(zombie.error).toBeNull();
        expect(zombie.data ?? []).toHaveLength(0);

        // The current claimant's write, with the current token, does land.
        const winner = await db
            .from("db_jobs")
            .update({ status: "done", finished_at: new Date().toISOString() })
            .eq("id", job.id)
            .eq("status", "running")
            .eq("attempts", reclaimed.attempts)
            .eq("claimed_at", reclaimed.claimed_at)
            .select("id");
        expect(winner.data ?? []).toHaveLength(1);
    });

    // ── Leases ──────────────────────────────────────────────────────────
    // "Stale" has to mean a silent worker, not a long job. `claimed_at`
    // cannot be the clock (it is the fencing token), so the runner renews
    // `heartbeat_at` through renew_db_job_lease while a handler executes, and
    // a running row is stale only when both are older than the threshold.

    /** The oldest a live runner's heartbeat gets: a minute inside the threshold. */
    const IN_TIME = () => new Date(Date.now() - (STALE - 60) * 1000).toISOString();

    const renew = async (job: Record<string, unknown>) => {
        const { data, error } = await db.rpc("renew_db_job_lease", {
            p_id: job.id,
            p_attempts: job.attempts,
            p_claimed_at: job.claimed_at,
        });
        if (error) throw new Error(error.message);
        return data as boolean;
    };

    it("does not hand a job to a second runner while its lease is being renewed", async () => {
        // Claimed 11 minutes ago, renewed since: a long job, not a crash.
        const job = await insertJob({
            status: "running",
            claimed_at: STALE_AGO,
            heartbeat_at: IN_TIME(),
            attempts: 1,
            max_attempts: 3,
        });
        const claimed = await claimBatch();
        expect(claimed.some((j) => j.id === job.id)).toBe(false);
        const single = await db.rpc("claim_db_job", { p_id: job.id, p_stale_seconds: STALE });
        expect(single.error).toBeNull();
        expect(single.data ?? []).toHaveLength(0);

        const after = await reload(job.id as string);
        expect(after).toMatchObject({ status: "running", attempts: 1, claimed_at: job.claimed_at });
    });

    it("does not fail a job on its last attempt as abandoned while its lease is being renewed", async () => {
        const job = await insertJob({
            status: "running",
            claimed_at: STALE_AGO,
            heartbeat_at: IN_TIME(),
            attempts: 3,
            max_attempts: 3,
        });
        await claimBatch();
        const after = await reload(job.id as string);
        expect(after.status).toBe("running");
        expect(after.last_error).toBeNull();
    });

    // A claim has no heartbeat until its first renewal, a minute in. Until
    // then the claim itself is the evidence that its worker is alive.
    it("does not fail a job on its last attempt as abandoned before its first renewal", async () => {
        const job = await insertJob({ attempts: 2, max_attempts: 3 });
        const { data, error } = await db.rpc("claim_db_job", { p_id: job.id, p_stale_seconds: STALE });
        expect(error).toBeNull();
        expect(data?.[0]).toMatchObject({ attempts: 3, heartbeat_at: null });

        const claimed = await claimBatch();
        expect(claimed.some((j) => j.id === job.id)).toBe(false);
        expect(await reload(job.id as string)).toMatchObject({
            status: "running",
            attempts: 3,
            last_error: null,
        });
    });

    it("takes a job back once its runner stops renewing, and starts the new claim with no heartbeat", async () => {
        const crashed = await insertJob({
            status: "running",
            claimed_at: new Date(Date.now() - 3 * (STALE + 60) * 1000).toISOString(),
            heartbeat_at: STALE_AGO,
            attempts: 1,
            max_attempts: 3,
        });
        const spent = await insertJob({
            status: "running",
            claimed_at: new Date(Date.now() - 3 * (STALE + 60) * 1000).toISOString(),
            heartbeat_at: STALE_AGO,
            attempts: 3,
            max_attempts: 3,
        });
        const mine = (await claimBatch()).find((j) => j.id === crashed.id);
        expect(mine).toBeTruthy();
        expect(mine).toMatchObject({ attempts: 2, heartbeat_at: null });
        // The dead runner's heartbeat cannot protect the new claim.
        expect(await renew(crashed)).toBe(false);

        const failed = await reload(spent.id as string);
        expect(failed.status).toBe("failed");
        expect(String(failed.last_error)).toMatch(/abandoned/);
    });

    it("claim_db_job (single id) takes a job back once its runner stops renewing", async () => {
        const crashed = await insertJob({
            status: "running",
            claimed_at: new Date(Date.now() - 3 * (STALE + 60) * 1000).toISOString(),
            heartbeat_at: STALE_AGO,
            attempts: 1,
            max_attempts: 3,
        });
        const { data, error } = await db.rpc("claim_db_job", { p_id: crashed.id, p_stale_seconds: STALE });
        expect(error).toBeNull();
        expect(data?.[0]).toMatchObject({ status: "running", attempts: 2, heartbeat_at: null });
    });

    it("clears a previous claim's heartbeat when a retried job is claimed again", async () => {
        const job = await insertJob({ status: "pending", attempts: 1, heartbeat_at: IN_TIME() });
        const { data, error } = await db.rpc("claim_db_job", { p_id: job.id, p_stale_seconds: STALE });
        expect(error).toBeNull();
        expect(data?.[0]).toMatchObject({ status: "running", attempts: 2, heartbeat_at: null });
    });

    it("renew_db_job_lease renews exactly the claim it is addressed to", async () => {
        const inserted = await insertJob({});
        const claim = await db.rpc("claim_db_job", { p_id: inserted.id, p_stale_seconds: STALE });
        const job = (claim.data ?? [])[0] as Record<string, unknown>;
        expect(job.heartbeat_at).toBeNull();

        // Another claim's token, in either half, renews nothing.
        expect(await renew({ ...job, attempts: (job.attempts as number) + 1 })).toBe(false);
        expect(await renew({ ...job, claimed_at: STALE_AGO })).toBe(false);
        expect((await reload(job.id as string)).heartbeat_at).toBeNull();

        expect(await renew(job)).toBe(true);
        const renewed = await reload(job.id as string);
        expect(renewed.heartbeat_at).not.toBeNull();
        // The fencing token is untouched: the outcome write still lands.
        expect(renewed).toMatchObject({ attempts: job.attempts, claimed_at: job.claimed_at });
        const done = await db
            .from("db_jobs")
            .update({ status: "done", finished_at: new Date().toISOString() })
            .eq("id", job.id)
            .eq("status", "running")
            .eq("attempts", job.attempts)
            .eq("claimed_at", job.claimed_at)
            .select("id");
        expect(done.data ?? []).toHaveLength(1);

        // A renewal that arrives after the job finished is refused.
        expect(await renew(job)).toBe(false);
        expect((await reload(job.id as string)).heartbeat_at).toBe(renewed.heartbeat_at);
    });

    it.skipIf(!anonKey)("refuses the renewal function to the browser's anonymous key", async () => {
        const anon = createClient(url!, anonKey!, {
            auth: { persistSession: false, autoRefreshToken: false },
        });
        const { error } = await anon.rpc("renew_db_job_lease", {
            p_id: "00000000-0000-0000-0000-000000000000",
            p_attempts: 1,
            p_claimed_at: STALE_AGO,
        });
        // Refused at the function itself: not merely missing, and not left to
        // the table behind it, which refuses this key as well.
        expect(error?.code).toBe("42501");
        expect(error?.message).toContain("function renew_db_job_lease");
    });

    // The whole path, with the real runner and the real claim SQL. Ten
    // minutes is too long to wait, so every clock is scaled by 300: a 2 s
    // threshold, renewals every 200 ms, the hour a kind built to run long is
    // vouched for (12 s), and a handler that runs for two and a half
    // thresholds (25 minutes at full scale). Before the runner renewed its
    // lease the second runner below was handed the job at every threshold,
    // the work ran three times at once, and the row ended `failed` although
    // every run had succeeded.
    it("runs a handler that outlives the stale threshold once, and records its result", async () => {
        const SHORT = 2;
        const kind = `stack.test.long.${Date.now()}`;
        const claimById = async (id: unknown) => {
            const { data, error } = await db.rpc("claim_db_job", { p_id: id, p_stale_seconds: SHORT });
            if (error) throw new Error(error.message);
            return (data ?? []) as DbJob[];
        };
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

        const row = await insertJob({ kind, max_attempts: 3 });
        const [claimed] = await claimById(row.id);
        expect(claimed).toBeTruthy();

        let runs = 0;
        let finish!: () => void;
        const working = new Promise<void>((resolve) => (finish = resolve));
        const run = processClaimedJob(
            db,
            { [kind]: async () => { runs += 1; await working; return { ok: true }; } },
            claimed,
            {},
            { leaseRenewMs: (SHORT * 1000) / 10, leaseMaxMs: SHORT * 6_000 },
        );

        // A second runner keeps asking for the job for 2.5 thresholds.
        const handedOut: DbJob[] = [];
        const until = Date.now() + SHORT * 2_500;
        while (Date.now() < until) {
            handedOut.push(...(await claimById(row.id)));
            await sleep(100);
        }
        finish();
        await run;

        expect(handedOut).toHaveLength(0);
        expect(runs).toBe(1);
        expect(await reload(row.id as string)).toMatchObject({
            status: "done",
            attempts: 1,
            last_error: null,
            result: { ok: true },
        });

        // Control: the same wait with nobody renewing is still a crash, so
        // the check above is not passing because nothing is ever taken back.
        const silent = await insertJob({ kind, max_attempts: 3 });
        expect(await claimById(silent.id)).toHaveLength(1);
        await sleep(SHORT * 1000 + 500);
        const retaken = await claimById(silent.id);
        expect(retaken).toHaveLength(1);
        expect(retaken[0].attempts).toBe(2);
    });
});
