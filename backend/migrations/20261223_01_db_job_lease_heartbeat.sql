-- Migration date: 2026-12-23
--
-- db_jobs: a claim is a lease that a live runner renews.
--
-- claim_db_jobs / claim_db_job presume a `running` job crashed once its claim
-- is p_stale_seconds (600) old, and until now nothing could say otherwise:
-- `claimed_at` is also the fencing token every outcome write is addressed
-- to, so a handler may not move it. A job that legitimately ran longer than
-- ten minutes was therefore handed to a second runner while the first was
-- still working. Each finished run's `done` write was fenced out by the next
-- claim, the work ran max_attempts times side by side, and the stale sweep
-- then recorded "abandoned: worker died mid-run and attempts are exhausted"
-- for a job whose every run had succeeded.
--
-- `heartbeat_at` is the lease clock, separate from the claim's identity. The
-- runner stamps it through renew_db_job_lease while a handler is executing,
-- for a bounded time (backend/src/lib/dbq/runner.ts), so a wedged handler is
-- still given up on. A `running` row is stale only when BOTH
-- its claim and its last heartbeat are older than p_stale_seconds, in the
-- batch claim, its abandoned sweep and the single-job claim alike. Every
-- claim clears it, so a heartbeat always belongs to the current claim.
--
-- Rollout in either order is safe. Before this migration the renewal call
-- fails and the runner behaves as it did. After it, a runner that does not
-- renew (an older release) leaves the column null and the claim SQL decides
-- exactly as before; a crashed worker stops renewing and its job is still
-- reclaimed p_stale_seconds after its last heartbeat.
--
-- The claim functions are otherwise unchanged from 20261101_14 (batch) and
-- 20260915_01 (single): same signatures, search_path and grants, restated.
-- Safe to re-run: add column if not exists, create or replace.

alter table public.db_jobs
  add column if not exists heartbeat_at timestamptz;

create or replace function public.claim_db_jobs(
  p_limit integer default 5,
  p_stale_seconds integer default 600,
  p_kind text default null
)
returns setof public.db_jobs
language sql set search_path = ''
as $$
  with abandoned as (
    update public.db_jobs
       set status = 'failed',
           finished_at = now(),
           last_error = coalesce(
             last_error,
             'abandoned: worker died mid-run and attempts are exhausted'
           )
     where status = 'running'
       and claimed_at < now() - make_interval(secs => p_stale_seconds)
       and (heartbeat_at is null
         or heartbeat_at < now() - make_interval(secs => p_stale_seconds))
       and attempts >= max_attempts
       and kind not in ('storage.cleanup', 'document.cleanup')
    returning id
  ), candidates as (
    -- One arm per way a row can be claimable, each read in run_at order
    -- from its own partial index and stopped after p_limit unlocked rows,
    -- then merged. A single OR of the three conditions could use no index
    -- order, so every tick read and sorted every due row. Arms are disjoint
    -- (by status, and by whether p_kind is given; that test is a one-time
    -- filter). Each arm may lock up to p_limit rows it then does not claim;
    -- those stay locked only until this statement's transaction ends.
    select arms.id from (
      select * from (select id,run_at from public.db_jobs
        where p_kind is null and status = 'pending' and run_at <= now()
        order by run_at limit p_limit for update skip locked) pending_any
      union all
      select * from (select id,run_at from public.db_jobs
        where kind = p_kind and status = 'pending' and run_at <= now()
        order by run_at limit p_limit for update skip locked) pending_kind
      -- Cleanup intents are retried forever, but politely: a revived
      -- `failed` row waits for its own run_at like everything else.
      union all
      select * from (select id,run_at from public.db_jobs
        where status = 'failed'
          and kind in ('storage.cleanup', 'document.cleanup')
          and run_at <= now()
          and (p_kind is null or kind = p_kind)
        order by run_at limit p_limit for update skip locked) failed_cleanup
      union all
      select * from (select id,run_at from public.db_jobs
        where status = 'running'
          and claimed_at < now() - make_interval(secs => p_stale_seconds)
          and (heartbeat_at is null
            or heartbeat_at < now() - make_interval(secs => p_stale_seconds))
          and (
            attempts < max_attempts
            or kind in ('storage.cleanup', 'document.cleanup')
          )
          and (p_kind is null or kind = p_kind)
        order by run_at limit p_limit for update skip locked) stale_running
    ) arms
    order by arms.run_at
    limit p_limit
  )
  update public.db_jobs j
     set status = 'running',
         claimed_at = now(),
         heartbeat_at = null,
         finished_at = null,
         attempts = case
           when j.kind in ('storage.cleanup', 'document.cleanup')
             then least(j.attempts::bigint + 1, 2147483647)::integer
           else j.attempts + 1
         end,
         max_attempts = case
           when j.kind in ('storage.cleanup', 'document.cleanup')
             then 2147483647
           else j.max_attempts
         end,
         -- Back the revived row off before running it, so a claimant that
         -- fails the row back to `failed` (an old runner rejecting an unknown
         -- kind) cannot re-enter this branch on the next tick.
         run_at = case
           when j.status = 'failed'
             and j.kind in ('storage.cleanup', 'document.cleanup')
             then now() + least(
               interval '10 minutes',
               make_interval(secs => 30 * least(j.attempts::bigint + 1, 20))
             )
           else j.run_at
         end,
         dedupe_key = case
           when j.status = 'failed'
             and j.kind in ('storage.cleanup', 'document.cleanup')
             then null
           else j.dedupe_key
         end
   -- Primary-key probes for the few claimed ids. A join to the CTE is
   -- planned without knowing p_limit and hash-joined the whole table.
   where j.id = any (array(select id from candidates))
  returning j.*;
$$;
revoke all on function public.claim_db_jobs(integer, integer, text)
  from public, anon, authenticated;
grant execute on function public.claim_db_jobs(integer, integer, text)
  to service_role;

-- Claim ONE job by id — the Redis-delivery path (transactional-outbox
-- pattern). When Redis is configured, enqueue also adds a BullMQ "delivery"
-- job carrying this row's id so pickup is instant; the worker still claims
-- through Postgres via this function, so a duplicate delivery (BullMQ retry,
-- poller backstop racing the delivery) can never double-run the job: the
-- second claimer matches zero rows. Same stale-running recovery as the batch
-- claim, including its attempt budget: a job that kills its worker must not be
-- redelivered forever. Terminally failing a spent stale row is left to the
-- batch claim above, which every deployment runs (as the delivery mechanism
-- without Redis, as the lost-delivery backstop with it).
create or replace function public.claim_db_job(
  p_id uuid,
  p_stale_seconds integer default 600
)
returns setof public.db_jobs
language sql set search_path = ''
as $$
  update public.db_jobs j
     set status = 'running',
         claimed_at = now(),
         heartbeat_at = null,
         finished_at = null,
         attempts = case
           when j.kind in ('storage.cleanup', 'document.cleanup')
             then least(j.attempts::bigint + 1, 2147483647)::integer
           else j.attempts + 1
         end,
         max_attempts = case
           when j.kind in ('storage.cleanup', 'document.cleanup')
             then 2147483647
           else j.max_attempts
         end,
         run_at = case
           when j.status = 'failed'
             and j.kind in ('storage.cleanup', 'document.cleanup')
             then now() + least(
               interval '10 minutes',
               make_interval(secs => 30 * least(j.attempts::bigint + 1, 20))
             )
           else j.run_at
         end,
         dedupe_key = case
           when j.status = 'failed'
             and j.kind in ('storage.cleanup', 'document.cleanup')
             then null
           else j.dedupe_key
         end
   where j.id = p_id
     and ((j.status = 'pending' and j.run_at <= now())
       or (j.status = 'failed'
           and j.kind in ('storage.cleanup', 'document.cleanup')
           and j.run_at <= now())
       or (j.status = 'running'
           and j.claimed_at < now() - make_interval(secs => p_stale_seconds)
           and (j.heartbeat_at is null
             or j.heartbeat_at < now() - make_interval(secs => p_stale_seconds))
           and (
             j.attempts < j.max_attempts
             or j.kind in ('storage.cleanup', 'document.cleanup')
           )))
  returning j.*;
$$;
revoke all on function public.claim_db_job(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.claim_db_job(uuid, integer)
  to service_role;

-- Renew the lease on ONE claim of one job. Addressed exactly like the
-- runner's fence (id + running + attempts + claimed_at), so a runner whose
-- job was re-claimed, deleted or finished renews nothing and is told so
-- (false): it may keep working, but it no longer owns the row. The clock is
-- the database's, like the claim's, so app-host clock skew cannot shorten or
-- stretch a lease.
create or replace function public.renew_db_job_lease(
  p_id uuid,
  p_attempts integer,
  p_claimed_at timestamptz
)
returns boolean
language sql set search_path = ''
as $$
  with renewed as (
    update public.db_jobs
       set heartbeat_at = now()
     where id = p_id
       and status = 'running'
       and attempts = p_attempts
       and claimed_at = p_claimed_at
    returning 1
  )
  select exists (select 1 from renewed);
$$;
revoke all on function public.renew_db_job_lease(uuid, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function public.renew_db_job_lease(uuid, integer, timestamptz)
  to service_role;

-- PostgREST caches the function signatures it exposes. Until it reloads, the
-- runner's renewals are answered "no such function" and leases lapse as before.
notify pgrst, 'reload schema';
