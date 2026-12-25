-- Migration date: 2026-12-25

-- One row is one attempt admitted to an anonymous Auth mail call. Keeping the
-- claims in Postgres makes the rolling-hour ceiling common to every backend
-- process instead of opening a fresh quota in each process.
create table if not exists public.auth_mail_budget_claims (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('signup', 'recovery')),
  claimed_at timestamptz not null default now()
);

create index if not exists auth_mail_budget_claims_claimed_at_idx
  on public.auth_mail_budget_claims(claimed_at);

alter table public.auth_mail_budget_claims enable row level security;
revoke all on public.auth_mail_budget_claims
  from public, anon, authenticated, service_role;

create or replace function public.claim_anonymous_auth_mail_budget(
  target_kind text,
  target_anonymous_hourly_limit integer,
  target_signup_hourly_limit integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  claim_time timestamptz;
  anonymous_claims bigint;
  signup_claims bigint;
begin
  if target_kind is null or target_kind not in ('signup', 'recovery') then
    raise exception using errcode = '22023', message = 'invalid_auth_mail_budget_kind';
  end if;
  if target_anonymous_hourly_limit is null
     or target_signup_hourly_limit is null
     or target_anonymous_hourly_limit not between 1 and 1000000
     or target_signup_hourly_limit not between 1 and target_anonymous_hourly_limit then
    raise exception using errcode = '22023', message = 'invalid_auth_mail_budget_limit';
  end if;

  -- The lock makes the count and insert one atomic reservation across all
  -- processes. It is namespaced so unrelated advisory-lock users never wait.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('anonymous-auth-mail-budget', 0)
  );
  claim_time := pg_catalog.clock_timestamp();

  -- Retain more than the rolling window for diagnosis without allowing this
  -- bounded ledger to grow forever.
  delete from public.auth_mail_budget_claims
  where claimed_at <= claim_time - interval '24 hours';

  select count(*), count(*) filter (where kind = 'signup')
    into anonymous_claims, signup_claims
  from public.auth_mail_budget_claims
  where claimed_at > claim_time - interval '1 hour';

  if anonymous_claims >= target_anonymous_hourly_limit
     or (target_kind = 'signup' and signup_claims >= target_signup_hourly_limit) then
    return false;
  end if;

  insert into public.auth_mail_budget_claims (kind, claimed_at)
  values (target_kind, claim_time);
  return true;
end;
$$;

revoke all on function public.claim_anonymous_auth_mail_budget(text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.claim_anonymous_auth_mail_budget(text, integer, integer)
  to service_role;

-- PostgREST caches exposed function signatures; make the RPC available as
-- soon as the migration commits.
notify pgrst, 'reload schema';
