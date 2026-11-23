-- The console's event log, kept for the organization.
--
-- The log lived in one browser's memory: the last 50 lines, gone on reload.
-- After the service on 2026-11-22 one language stalled while another kept
-- working, and by the time anyone asked what the log had said, there was no
-- log. The console now sends each line here as well (web/src/lib/eventOutbox.ts),
-- so a past service can be read back by the organization's operators and by
-- whoever is supporting them.
--
-- WHAT A ROW IS: one line of the log. Language names, audio device labels,
-- room codes, connection states and error text from the browser and the
-- engine. Never caption text, and never a key or a token — the console strips
-- anything shaped like one before it sends (eventOutbox.scrub), and nothing
-- that writes a line is ever handed one.
--
-- There is no sessions table. A session is the lines that share a
-- `session_id` (minted by the console at Go Live); its first line says what
-- was started. One kind of row means one write path, and a session that was
-- cut off by a closed laptop is still every line it managed to send.

create table if not exists public.console_events (
  -- Minted by the console, so a batch sent twice (the answer to the first was
  -- lost on a bad connection) stores once.
  id uuid primary key,
  church_id uuid not null references public.churches (id) on delete cascade,
  -- Null for a line written outside a session: the sound check, a device
  -- warning before Go Live.
  session_id uuid,
  -- The console's clock when the line was written, and its place in that
  -- page's log, which orders two lines written in the same millisecond.
  at timestamptz not null,
  seq integer not null default 0,
  kind text not null check (kind in ('state', 'error', 'device')),
  message text not null check (length(message) between 1 and 500),
  -- Who was signed in at the console that sent it. Kept when the account goes.
  user_id uuid references auth.users (id) on delete set null,
  -- This server's clock. The limits and the retention below go by this one:
  -- `at` is whatever the console said.
  received_at timestamptz not null default now()
);

create index if not exists console_events_church_at_idx
  on public.console_events (church_id, at desc);
create index if not exists console_events_session_idx
  on public.console_events (session_id, at, seq) where session_id is not null;
create index if not exists console_events_church_received_idx
  on public.console_events (church_id, received_at);

alter table public.console_events enable row level security;

-- Readable by the organization's members. Written by nobody directly: row-level
-- security decides which ROWS, and has nothing to say about how many or how
-- large, so the one way in is log_console_events below, which does.
revoke all on public.console_events from anon, authenticated;
grant select on public.console_events to authenticated;

-- How long a line is kept. Read by the policy below as the signed-in caller,
-- so `authenticated` may execute it; it says nothing but a number of days.
create or replace function public.console_events_retention()
returns interval
language sql
immutable
set search_path = public
as $$ select interval '90 days' $$;

revoke all on function public.console_events_retention() from public, anon;
grant execute on function public.console_events_retention() to authenticated;

-- A line past its retention cannot be read by a member, whether or not
-- anything has got round to deleting it yet. Deleting is housekeeping (below,
-- and it needs pg_cron to reach an organization that has stopped sending);
-- "kept for 90 days" must not depend on housekeeping having run.
drop policy if exists console_events_read_own on public.console_events;
create policy console_events_read_own on public.console_events
  for select to authenticated
  using (
    church_id in (select public.current_user_church_ids())
    and received_at > now() - public.console_events_retention()
  );

-- Stores a batch of log lines for `church`, on behalf of the signed-in caller.
--
--   'stored'  the batch is in (lines already stored are skipped, not errors)
--   'limit'   the organization has sent its lines for the day; the console
--             drops the batch rather than send it again
--
-- An organization may store 5,000 lines in any 24 hours. A service writes a
-- few hundred; the limit is there so a console that has gone wrong (or been
-- modified) cannot fill the table. It is exact: calls for one organization
-- take turns, and a batch that would cross the limit is stored up to it.
--
-- Raises for a caller who is not signed in or not a member, and for a batch
-- over 200 lines. A line the console should never have sent (an unknown kind,
-- an empty message, no id) is skipped; a message over 500 characters is cut.
create or replace function public.log_console_events(church uuid, entries jsonb)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  caller uuid := auth.uid();
  room integer;
begin
  if caller is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if not exists (
    select 1 from public.memberships where user_id = caller and church_id = church
  ) then
    raise exception 'not a member of this organization' using errcode = '42501';
  end if;
  if entries is null or jsonb_typeof(entries) <> 'array' then
    raise exception 'entries must be an array' using errcode = '22023';
  end if;
  if jsonb_array_length(entries) > 200 then
    raise exception 'at most 200 entries in one batch' using errcode = '22023';
  end if;

  -- Retention, done here as well as by the nightly job at the end of this
  -- file: this one needs nothing installed, that one reaches an organization
  -- that has stopped sending.
  delete from public.console_events
    where church_id = church
      and received_at < now() - public.console_events_retention();

  -- One call at a time per organization, until this transaction ends:
  -- otherwise two batches both count the same room and both fill it.
  perform pg_advisory_xact_lock(hashtextextended('console_events:' || church::text, 0));

  select 5000 - count(*) into room from public.console_events
    where church_id = church and received_at > now() - interval '1 day';
  if room <= 0 then
    return 'limit';
  end if;

  insert into public.console_events (id, church_id, session_id, at, seq, kind, message, user_id)
  select
    line.id,
    church,
    line.session_id,
    -- A console whose clock is ahead must not write lines that sort after
    -- everything that really happens later.
    least(line.at, now() + interval '5 minutes'),
    coalesce(line.seq, 0),
    line.kind,
    left(line.message, 500),
    caller
  from jsonb_to_recordset(entries) as line (
    id uuid, session_id uuid, at timestamptz, seq integer, kind text, message text
  )
  where line.id is not null
    and line.at is not null
    and line.kind in ('state', 'error', 'device')
    and length(line.message) > 0
    -- A line already stored takes no room, so a batch sent again near the
    -- limit is not refused for lines that are already in.
    and not exists (select 1 from public.console_events held where held.id = line.id)
  order by line.at, line.seq
  limit room
  on conflict (id) do nothing;

  return 'stored';
end;
$$;

-- `from public` does not reach anon on Supabase (20261111090000).
revoke all on function public.log_console_events(uuid, jsonb) from public, anon;
grant execute on function public.log_console_events(uuid, jsonb) to authenticated;

-- The sessions an organization has run, newest line last: what the console's
-- "Past sessions" list reads. `security_invoker`, so the view is answered with
-- the caller's own rights and console_events' policy applies — a view is
-- otherwise read as its owner, past row-level security.
create or replace view public.console_sessions
with (security_invoker = true) as
  select
    church_id,
    session_id,
    min(at) as started_at,
    max(at) as ended_at,
    count(*)::integer as lines,
    (count(*) filter (where kind = 'error'))::integer as errors
  from public.console_events
  where session_id is not null
  group by church_id, session_id;

revoke all on public.console_sessions from anon, authenticated;
grant select on public.console_sessions to authenticated;

-- Deletes every line past its retention. SERVICE ROLE (and the nightly job).
create or replace function public.prune_console_events()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  removed integer;
begin
  delete from public.console_events
    where received_at < now() - public.console_events_retention();
  get diagnostics removed = row_count;
  return removed;
end;
$$;

revoke all on function public.prune_console_events() from public, anon, authenticated;

-- Nightly, where pg_cron is installed (Database → Extensions on Supabase).
-- Without it nothing here fails: an organization's old lines are still removed
-- each time its console sends new ones, and prune_console_events() can be run
-- by hand. Scheduling by name replaces a job of the same name, so applying
-- this twice leaves one job.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule(
      'prune-console-events',
      '17 4 * * *',
      'select public.prune_console_events()'
    );
  else
    raise notice 'pg_cron is not installed: console_events is pruned per organization on write only';
  end if;
end;
$$;
