-- Transcripts an organization has chosen to share, to improve translation.
--
-- OFF until a member of the organization turns it on. A transcript is what
-- people said in a room, in a church often about their faith, so the rules are
-- kept here in the database and not only in the console that calls it:
--
--   * Nothing is stored without a current consent, and every batch names the
--     consent it was recorded under. A session recorded before sharing was
--     turned on, or under a consent since withdrawn, is refused.
--   * Withdrawing deletes everything the organization has shared, in the same
--     transaction.
--   * No browser can read it back, the organization's own included. Only the
--     service role can.
--   * A line is kept for one year.
--
-- Text only. There is no audio here and no column for any.
--
-- Safe in either order with the code: the console hides the switch while these
-- functions are missing, and the tables are empty while nobody has it.

-- Every time sharing was turned on or off, by whom, and which wording they
-- were shown. The latest row is the current answer. Kept as a record: being
-- able to show who agreed, and to what, is the point of asking.
create table if not exists public.transcript_consents (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,
  church_id uuid not null references public.churches (id) on delete cascade,
  granted boolean not null,
  wording integer not null,
  user_id uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists transcript_consents_church_idx
  on public.transcript_consents (church_id, seq desc);

create table if not exists public.shared_transcript_lines (
  -- Minted by the console, so a batch sent twice stores once.
  id uuid primary key,
  church_id uuid not null references public.churches (id) on delete cascade,
  -- The same id the session has in console_events.
  session_id uuid not null,
  consent_id uuid not null references public.transcript_consents (id) on delete cascade,
  language text not null check (length(language) between 1 and 20),
  -- 'heard' is the translator's transcript of the speaker, 'said' its
  -- translation. Both are the model's words.
  role text not null check (role in ('heard', 'said')),
  at timestamptz not null,
  seq integer not null default 0,
  model text not null check (length(model) between 1 and 100),
  text text not null check (length(text) between 1 and 2000),
  received_at timestamptz not null default now()
);

create index if not exists shared_transcript_lines_session_idx
  on public.shared_transcript_lines (church_id, session_id, at, seq);
create index if not exists shared_transcript_lines_received_idx
  on public.shared_transcript_lines (church_id, received_at);

-- Sessions an operator deleted. The id alone, kept so that a batch already on
-- its way when the delete was pressed is refused when it lands.
create table if not exists public.shared_transcript_deletions (
  church_id uuid not null references public.churches (id) on delete cascade,
  session_id uuid not null,
  deleted_at timestamptz not null default now(),
  primary key (church_id, session_id)
);

alter table public.shared_transcript_deletions enable row level security;
revoke all on public.shared_transcript_deletions from anon, authenticated;
alter table public.transcript_consents enable row level security;
alter table public.shared_transcript_lines enable row level security;
revoke all on public.transcript_consents from anon, authenticated;
revoke all on public.shared_transcript_lines from anon, authenticated;

-- Raises unless the caller is a signed-in member of `church`. Every function
-- below starts here.
create or replace function public.require_church_member(church uuid)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if not exists (
    select 1 from public.memberships where user_id = auth.uid() and church_id = church
  ) then
    raise exception 'not a member of this organization' using errcode = '42501';
  end if;
end;
$$;

-- The consent in force for `church`, or null when sharing is off.
create or replace function public.current_transcript_consent(church uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select case when latest.granted then latest.id end
  from (
    select id, granted from public.transcript_consents
    where church_id = church
    order by seq desc
    limit 1
  ) latest;
$$;

revoke all on function public.require_church_member(uuid) from public, anon, authenticated;
revoke all on function public.current_transcript_consent(uuid) from public, anon, authenticated;

-- What the console's switch shows: the consent in force, or null for off.
create or replace function public.transcript_sharing(church uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.require_church_member(church);
  return public.current_transcript_consent(church);
end;
$$;

-- Turns sharing on or off for `church`, and returns what transcript_sharing
-- would. Off deletes everything shared. Asking for what is already so changes
-- nothing, so a second laptop's click cannot restart a consent.
create or replace function public.set_transcript_sharing(church uuid, share boolean, wording integer)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  consent uuid;
begin
  perform public.require_church_member(church);
  if share is null or wording is null then
    raise exception 'share and wording are required' using errcode = '22023';
  end if;
  -- The same lock as storing a batch: a withdrawal cannot slip between a
  -- batch's check and its insert and leave the batch behind.
  perform pg_advisory_xact_lock(hashtextextended('shared_transcripts:' || church::text, 0));
  consent := public.current_transcript_consent(church);
  if share and consent is null then
    insert into public.transcript_consents (church_id, granted, wording, user_id)
      values (church, true, wording, auth.uid())
      returning id into consent;
  elsif not share then
    if consent is not null then
      insert into public.transcript_consents (church_id, granted, wording, user_id)
        values (church, false, wording, auth.uid());
    end if;
    delete from public.shared_transcript_lines where church_id = church;
    consent := null;
  end if;
  return consent;
end;
$$;

-- Stores a batch of one session's lines.
--
--   'stored'  the batch is in (lines already stored are skipped)
--   'off'     `consent` is not the consent in force; nothing was stored
--   'deleted' an operator deleted this session; nothing was stored
--   'limit'   the organization has sent its lines for the day
--
-- A line of the wrong shape is skipped; text over 2,000 characters is cut.
create or replace function public.share_transcript_lines(
  church uuid,
  consent uuid,
  session uuid,
  entries jsonb
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  room integer;
begin
  perform public.require_church_member(church);
  if session is null or entries is null or jsonb_typeof(entries) <> 'array' then
    raise exception 'a session and an array of entries are required' using errcode = '22023';
  end if;
  if jsonb_array_length(entries) > 200 then
    raise exception 'at most 200 entries in one batch' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('shared_transcripts:' || church::text, 0));
  if consent is null or consent is distinct from public.current_transcript_consent(church) then
    return 'off';
  end if;
  if exists (
    select 1 from public.shared_transcript_deletions where church_id = church and session_id = session
  ) then
    return 'deleted';
  end if;

  delete from public.shared_transcript_lines
    where church_id = church and received_at < now() - interval '1 year';

  -- A long day in many languages is a few thousand lines.
  select 30000 - count(*) into room from public.shared_transcript_lines
    where church_id = church and received_at > now() - interval '1 day';
  -- All or none: the console sends a refused batch again another day.
  -- Lines already stored take no room.
  if room < (
    select count(*) from jsonb_to_recordset(entries) as line (id uuid)
    where not exists (select 1 from public.shared_transcript_lines held where held.id = line.id)
  ) then
    return 'limit';
  end if;

  insert into public.shared_transcript_lines
    (id, church_id, session_id, consent_id, language, role, at, seq, model, text)
  select line.id, church, session, consent, line.language, line.role, line.at,
         coalesce(line.seq, 0), line.model, left(line.text, 2000)
  from jsonb_to_recordset(entries) as line (
    id uuid, language text, role text, at timestamptz, seq integer, model text, text text
  )
  where line.id is not null
    and line.at is not null
    and line.role in ('heard', 'said')
    and length(line.language) between 1 and 20
    and length(line.model) between 1 and 100
    and length(line.text) > 0
  on conflict (id) do nothing;

  return 'stored';
end;
$$;

-- Deletes one shared session: what the console's Delete does for a transcript
-- that has been shared, or may be on its way.
create or replace function public.delete_shared_session(church uuid, session uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.require_church_member(church);
  perform pg_advisory_xact_lock(hashtextextended('shared_transcripts:' || church::text, 0));
  insert into public.shared_transcript_deletions (church_id, session_id)
    values (church, session) on conflict do nothing;
  delete from public.shared_transcript_lines where church_id = church and session_id = session;
end;
$$;

-- `from public` does not reach anon on Supabase (20261111090000).
revoke all on function public.transcript_sharing(uuid) from public, anon;
revoke all on function public.set_transcript_sharing(uuid, boolean, integer) from public, anon;
revoke all on function public.share_transcript_lines(uuid, uuid, uuid, jsonb) from public, anon;
revoke all on function public.delete_shared_session(uuid, uuid) from public, anon;
grant execute on function public.transcript_sharing(uuid) to authenticated;
grant execute on function public.set_transcript_sharing(uuid, boolean, integer) to authenticated;
grant execute on function public.share_transcript_lines(uuid, uuid, uuid, jsonb) to authenticated;
grant execute on function public.delete_shared_session(uuid, uuid) to authenticated;

-- Deletes every line past its year. SERVICE ROLE (and the nightly job).
create or replace function public.prune_shared_transcripts()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  removed integer;
begin
  -- Rows an organization is deleting right now are left to it: waiting for them
  -- could deadlock, and it is the withdrawal that would be the one to fail.
  delete from public.shared_transcript_lines where id in (
    select id from public.shared_transcript_lines
    where received_at < now() - interval '1 year'
    for update skip locked
  );
  get diagnostics removed = row_count;
  return removed;
end;
$$;

revoke all on function public.prune_shared_transcripts() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule(
      'prune-shared-transcripts',
      '27 4 * * *',
      'select public.prune_shared_transcripts()'
    );
  else
    raise notice 'pg_cron is not installed: shared transcripts are pruned per organization on write only';
  end if;
end;
$$;
