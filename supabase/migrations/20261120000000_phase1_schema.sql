-- Phase 1 schema — SECURED draft.
-- Same-owner references are enforced with composite foreign keys (id, user_id),
-- server-owned tables (occurrences, attempts, audit, deletion jobs) are read-only
-- for clients, and every table has same-owner RLS. Proven by the two-user test in
-- tests/rls.test.ts (real Postgres via PGlite): user A cannot read or reference
-- user B's rows. The deliberate deployment stop was removed only after that test passed.

-- Compatibility stubs: on a real Supabase project auth.users and auth.uid() already
-- exist and nothing below replaces them. On a plain Postgres they are created minimally.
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
-- gen_random_uuid() is built in on Postgres 13+; no extension needed.

-- 1. profiles
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  timezone text not null default 'UTC',
  quiet_start text not null default '22:00',
  quiet_end text not null default '07:00',
  show_title boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.profiles enable row level security;
create policy "profiles_select_own" on public.profiles for select using (auth.uid() = id);
create policy "profiles_insert_own" on public.profiles for insert with check (auth.uid() = id);
create policy "profiles_update_own" on public.profiles for update using (auth.uid() = id);
create policy "profiles_delete_own" on public.profiles for delete using (auth.uid() = id);

-- 2. notes (unique (id, user_id) lets children enforce same-owner references)
create table if not exists public.notes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  text text not null,
  pinned boolean not null default false,
  version integer not null default 1,
  search_tsv tsvector generated always as (to_tsvector('english', coalesce(text, ''))) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);
create index if not exists notes_user_idx on public.notes(user_id, pinned desc, updated_at desc);
create index if not exists notes_search_idx on public.notes using gin(search_tsv);
alter table public.notes enable row level security;
create policy "notes_all_own" on public.notes for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 3. note_versions: the note must belong to the SAME user (composite FK).
create table if not exists public.note_versions (
  id uuid primary key default gen_random_uuid(),
  note_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  version integer not null,
  text text not null,
  created_at timestamptz not null default now(),
  unique(note_id, version),
  foreign key (note_id, user_id) references public.notes(id, user_id) on delete cascade
);
alter table public.note_versions enable row level security;
create policy "note_versions_all_own" on public.note_versions for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 4. tasks: note_id (when set) must be the SAME user's note.
create table if not exists public.tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  note_id uuid,
  title text not null,
  due_at timestamptz,
  due_tz text not null default 'UTC',
  status text not null default 'open' check (status in ('open', 'done', 'dismissed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (note_id, user_id) references public.notes(id, user_id) on delete set null (note_id)
);
create index if not exists tasks_user_status_idx on public.tasks(user_id, status, due_at);
alter table public.tasks enable row level security;
create policy "tasks_all_own" on public.tasks for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 5. reminders: the task must belong to the SAME user.
create table if not exists public.reminders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid not null,
  remind_at timestamptz not null,
  timezone text not null default 'UTC',
  recurrence text check (recurrence in ('none', 'daily', 'monthly') or recurrence is null),
  local_time text,
  day_of_month integer,
  status text not null default 'Scheduled' check (status in ('Scheduled', 'Queued', 'Accepted by push service', 'Failed', 'Completed', 'Cancelled')),
  idempotency_key text not null,
  expiry_minutes integer not null default 120,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(user_id, idempotency_key),
  unique (id, user_id),
  foreign key (task_id, user_id) references public.tasks(id, user_id) on delete cascade
);
alter table public.reminders enable row level security;
create policy "reminders_all_own" on public.reminders for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
-- 6. reminder_occurrences: SERVER-OWNED. Clients may read their own rows only;
-- the scheduler (direct DB owner connection) is the only writer. Both references
-- are same-owner composite FKs.
create table if not exists public.reminder_occurrences (
  id uuid primary key default gen_random_uuid(),
  reminder_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid not null,
  scheduled_for timestamptz not null,
  timezone text not null default 'UTC',
  status text not null default 'Scheduled' check (status in ('Scheduled', 'Queued', 'Accepted by push service', 'Failed', 'Completed', 'Cancelled', 'Expired')),
  locked_by text,
  locked_at timestamptz,
  retry_count integer not null default 0,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (reminder_id, user_id) references public.reminders(id, user_id) on delete cascade,
  foreign key (task_id, user_id) references public.tasks(id, user_id) on delete cascade
);
create index if not exists occurrences_due_idx on public.reminder_occurrences(status, scheduled_for);
alter table public.reminder_occurrences enable row level security;
create policy "reminder_occurrences_select_own" on public.reminder_occurrences for select using (auth.uid() = user_id);

-- 7. push_subscriptions
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_label text not null default 'Browser device',
  endpoint text not null,
  p256dh text not null,
  auth text not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(user_id, endpoint),
  unique (id, user_id)
);
alter table public.push_subscriptions enable row level security;
create policy "push_subscriptions_all_own" on public.push_subscriptions for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 8. notification_attempts: SERVER-OWNED, read-only for clients. All three
-- references are same-owner composite FKs.
create table if not exists public.notification_attempts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  reminder_id uuid not null,
  occurrence_id uuid not null,
  subscription_id uuid not null,
  dispatch_key text not null unique,
  status text not null check (status in ('Accepted by push service', 'Failed')),
  attempt_number integer not null default 1,
  error_code text,
  created_at timestamptz not null default now(),
  foreign key (reminder_id, user_id) references public.reminders(id, user_id) on delete cascade,
  foreign key (occurrence_id, user_id) references public.reminder_occurrences(id, user_id) on delete cascade,
  foreign key (subscription_id, user_id) references public.push_subscriptions(id, user_id) on delete cascade
);
alter table public.notification_attempts enable row level security;
create policy "notification_attempts_select_own" on public.notification_attempts for select using (auth.uid() = user_id);

-- 9. audit_events: SERVER-OWNED, read-only for clients (never logs note text).
create table if not exists public.audit_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  action text not null,
  entity_type text not null,
  entity_id text not null,
  created_at timestamptz not null default now()
);
alter table public.audit_events enable row level security;
create policy "audit_events_select_own" on public.audit_events for select using (auth.uid() = user_id);

-- 10. deletion_jobs: SERVER-OWNED, read-only for clients.
create table if not exists public.deletion_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  status text not null default 'completed' check (status in ('queued', 'completed', 'failed')),
  requested_at timestamptz not null default now(),
  completed_at timestamptz
);
alter table public.deletion_jobs enable row level security;
create policy "deletion_jobs_select_own" on public.deletion_jobs for select using (auth.uid() = user_id);

-- 11. ai_suggestions (Phase 2 table): the note must belong to the SAME user.
create table if not exists public.ai_suggestions (
  id uuid primary key default gen_random_uuid(),
  note_id uuid not null,
  note_version integer not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  task_text text not null,
  source_quote text not null,
  proposed_due_at timestamptz,
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'dismissed')),
  created_at timestamptz not null default now(),
  foreign key (note_id, user_id) references public.notes(id, user_id) on delete cascade
);
alter table public.ai_suggestions enable row level security;
create policy "ai_suggestions_all_own" on public.ai_suggestions for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Client grants: only what the policies allow. Server-owned tables get SELECT only,
-- so even a policy mistake cannot grant client writes there.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant usage on schema public to authenticated;
    grant select, insert, update, delete on
      public.profiles, public.notes, public.note_versions, public.tasks,
      public.reminders, public.push_subscriptions, public.ai_suggestions to authenticated;
    grant select on
      public.reminder_occurrences, public.notification_attempts,
      public.audit_events, public.deletion_jobs to authenticated;
  end if;
end $$;
