-- Delivery slice (Phase 2, minimal): scheduling-only server storage.
-- SEPARATE from the blocked draft in supabase/migrations/ (untouched, still refuses to deploy).
-- These tables carry their own strict same-owner RLS, proven by the two-user test before
-- this is applied anywhere. Apply manually only after that test passes:
--   psql "$SUPABASE_DB_URL" -f supabase/delivery/001_delivery_slice.sql

-- Compatibility stubs: on a real Supabase project auth.users and auth.uid() already exist
-- and nothing below replaces them. On a plain Postgres (tests) they are created minimally.
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key, email text);
do $$ begin
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'auth' and p.proname = 'uid'
  ) then
    create function auth.uid() returns uuid language sql stable as
      $f$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $f$;
  end if;
end $$;

-- 1. Scheduling-only tasks. due_at is ALWAYS UTC; conversion from the user's Settings
--    time zone happens once, at save time (lib/tz.ts). Local-only notes are not stored here.
create table if not exists public.delivery_tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 200),
  due_at timestamptz not null,
  status text not null default 'active' check (status in ('active', 'cancelled', 'done')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists delivery_tasks_due_idx on public.delivery_tasks(status, due_at);
alter table public.delivery_tasks enable row level security;
drop policy if exists "delivery_tasks_own" on public.delivery_tasks;
create policy "delivery_tasks_own" on public.delivery_tasks
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 2. Push subscriptions (one row per browser endpoint).
create table if not exists public.delivery_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique check (endpoint like 'https://%'),
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
alter table public.delivery_push_subscriptions enable row level security;
drop policy if exists "delivery_push_subscriptions_own" on public.delivery_push_subscriptions;
create policy "delivery_push_subscriptions_own" on public.delivery_push_subscriptions
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 3. Exactly-once claims + delivery log. One row per task occurrence, ever.
--    NO client policies on purpose: RLS denies authenticated users everything here
--    (they cannot read, write or reference another user's task through a claim).
--    Only the scheduler (direct DB connection, table owner) touches this table.
--    status: claimed -> sent-push | sent-email | failed. 'failed' is terminal: no endless retries.
--    A 'claimed' row older than the stale window can be re-claimed (crash recovery).
create table if not exists public.delivery_claims (
  task_id uuid primary key references public.delivery_tasks(id) on delete cascade,
  token text not null,
  status text not null default 'claimed' check (status in ('claimed', 'sent-push', 'sent-email', 'failed')),
  detail text,
  claimed_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.delivery_claims enable row level security;

-- Grants for the client role (RLS still applies on top). The scheduler connects as the
-- table owner and bypasses RLS; clients never get the claims table.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant usage on schema public to authenticated;
    grant select, insert, update, delete on public.delivery_tasks to authenticated;
    grant select, insert, update, delete on public.delivery_push_subscriptions to authenticated;
  end if;
end $$;
