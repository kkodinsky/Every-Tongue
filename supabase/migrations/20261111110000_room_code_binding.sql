-- A permanent room code belongs to the organization that set it.
--
-- Rooms are a namespace on /api/signal: whoever claims a free code first holds
-- it. For a fresh random code per session that is fine — nobody knows the code
-- before the console shows it. A PERMANENT code is printed on a program or a
-- sign by the door, and until now anyone who had read it could open the room
-- while the church's console was offline and answer the phones that scanned
-- the sign with their own audio (api/signal.ts header, corrected 2026-11-11).
--
-- This table is the missing ownership record. `room_codes` existed once before
-- (20260816124258) and was dropped (20260903120000) because nothing read it
-- and the signalling function had to work for a console that never signed in.
-- Both have changed: every console is signed in since 2026-11-08, its claim
-- carries its token, and /api/signal now asks `room_code_status` before it
-- lets anyone TAKE a room.
--
-- A code with no row here is nobody's, and behaves exactly as before — that is
-- every random per-session code. Only a code an organization has bound is
-- refused to everyone else, and only to a console TAKING the room: a binding
-- never displaces a room that was already open when it was made (anyone
-- signed in can bind any unbound code, including the random code on another
-- church's screen right now).

create table if not exists public.room_codes (
  code text primary key check (code ~ '^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$'),
  church_id uuid not null references public.churches (id) on delete cascade,
  -- Since when the code has been this organization's. A room taken before
  -- this moment is not this binding's to refuse (room_code_status).
  created_at timestamptz not null default now(),
  -- The last time the organization's console opened a room on this code.
  -- Null for a code that was typed into Settings and never used, which is
  -- what the cap below gives up first.
  used_at timestamptz
);

create index if not exists room_codes_church_id_idx on public.room_codes (church_id);

alter table public.room_codes enable row level security;

-- Readable by the organization's members; written only through
-- bind_room_code below, which is the one place that decides "first to bind
-- holds it".
revoke all on public.room_codes from anon, authenticated;
grant select on public.room_codes to authenticated;

drop policy if exists room_codes_read_own on public.room_codes;
create policy room_codes_read_own on public.room_codes
  for select to authenticated
  using (church_id in (select public.current_user_church_ids()));

-- Binds `room_code` to `church`, for a signed-in member of that church.
-- `in_use` is true when a console is opening a room on the code (as opposed
-- to somebody typing it into Settings).
--
--   'bound'      the code is this organization's (now, or already)
--   'taken'      another organization bound it first
--   'not_member' the caller does not belong to `church`
--   'bad_code'   not a room code
--
-- An organization keeps at most three codes, so a free account cannot park
-- codes without limit. Past three, what goes is chosen so that trying codes
-- in Settings can never cost a church the code on its door: the code being
-- bound now is kept, then the codes a console has actually opened (most
-- recent first), then codes that were only ever typed.
create or replace function public.bind_room_code(room_code text, church uuid, in_use boolean default false)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  owner uuid;
begin
  if auth.uid() is null
     or not exists (select 1 from memberships m where m.user_id = auth.uid() and m.church_id = church) then
    return 'not_member';
  end if;
  if room_code is null or room_code !~ '^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$' then
    return 'bad_code';
  end if;

  insert into room_codes (code, church_id, used_at)
  values (room_code, church, case when in_use then now() end)
  on conflict (code) do update
    set used_at = case when in_use then now() else room_codes.used_at end
    where room_codes.church_id = excluded.church_id
  returning church_id into owner;

  -- No row came back: the code exists and is another organization's.
  if owner is null then
    return 'taken';
  end if;

  delete from room_codes r
   where r.church_id = church
     and r.code not in (
       select k.code from room_codes k
        where k.church_id = church
        order by (k.code = room_code) desc, k.used_at desc nulls last, k.created_at desc, k.code
        limit 3
     );
  return 'bound';
end;
$$;

-- Whose is `room_code`, as far as the caller is concerned? Asked by
-- /api/signal with the console's own token before a room is taken.
--
--   'free'   nobody has bound it (every random per-session code)
--   'yours'  bound to an organization the caller belongs to
--   'taken'  bound to an organization the caller does not belong to
--
-- With `taken_at`, the question is about a room the caller took at that
-- moment: a code bound to somebody else only AFTER it reads as 'free', because
-- a binding does not displace a room that was already open.
--
-- It tells any signed-in caller whether a code is bound, and nothing else. A
-- permanent code is printed on a wall, so that is not a secret worth keeping.
create or replace function public.room_code_status(room_code text, taken_at timestamptz default null)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when exists (
      select 1 from room_codes r
        join memberships m on m.church_id = r.church_id
       where r.code = room_code and m.user_id = auth.uid()
    ) then 'yours'
    when exists (
      select 1 from room_codes r
       where r.code = room_code and (taken_at is null or r.created_at <= taken_at)
    ) then 'taken'
    else 'free'
  end;
$$;

-- Supabase grants EXECUTE on new functions to anon by default privileges, and
-- `from public` does not reach it (see 20261111090000_function_hygiene.sql).
revoke all on function public.bind_room_code(text, uuid, boolean) from public, anon;
revoke all on function public.room_code_status(text, timestamptz) from public, anon;
grant execute on function public.bind_room_code(text, uuid, boolean) to authenticated;
grant execute on function public.room_code_status(text, timestamptz) to authenticated;

-- The codes organizations have ALREADY printed. Without this, the first
-- account to bind a code after this ships would own it — and that could be a
-- stranger who read the sign, signing up before the church next opens its
-- console. Every permanent code saved to an organization's settings is bound
-- to that organization here, as in use, and dated from when those settings
-- were last saved rather than from today. Where two organizations saved the
-- same code, the older organization keeps it and the other is told at its
-- next session.
insert into public.room_codes (code, church_id, created_at, used_at)
select distinct on (cfg.config ->> 'fixedRoomCode')
       cfg.config ->> 'fixedRoomCode', cfg.church_id, cfg.updated_at, now()
  from public.console_config cfg
  join public.churches c on c.id = cfg.church_id
 where cfg.config ->> 'fixedRoomCode' ~ '^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$'
 order by cfg.config ->> 'fixedRoomCode', c.created_at, c.id
on conflict (code) do nothing;
