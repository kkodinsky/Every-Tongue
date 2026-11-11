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
-- refused to everyone else.

create table if not exists public.room_codes (
  code text primary key check (code ~ '^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$'),
  church_id uuid not null references public.churches (id) on delete cascade,
  created_at timestamptz not null default now(),
  -- Refreshed every time the organization's console opens the room, so the
  -- cap below drops the code nobody uses rather than the one on the door.
  last_used_at timestamptz not null default now()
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
--
--   'bound'      the code is this organization's (now, or already)
--   'taken'      another organization bound it first
--   'not_member' the caller does not belong to `church`
--   'bad_code'   not a room code
--
-- An organization keeps at most three codes: the one on the sign, and room to
-- change it (or run a second room) without asking anyone. Binding a fourth
-- drops the one used longest ago, so a free account cannot park codes without
-- limit and a church that reprints its sign does not hold the old code
-- forever.
create or replace function public.bind_room_code(room_code text, church uuid)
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

  insert into room_codes (code, church_id) values (room_code, church)
  on conflict (code) do update set last_used_at = now()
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
        order by k.last_used_at desc, k.code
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
-- It tells any signed-in caller whether a code is bound, and nothing else. A
-- permanent code is printed on a wall, so that is not a secret worth keeping.
create or replace function public.room_code_status(room_code text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when not exists (select 1 from room_codes r where r.code = room_code) then 'free'
    when exists (
      select 1 from room_codes r
        join memberships m on m.church_id = r.church_id
       where r.code = room_code and m.user_id = auth.uid()
    ) then 'yours'
    else 'taken'
  end;
$$;

-- Supabase grants EXECUTE on new functions to anon by default privileges, and
-- `from public` does not reach it (see 20261111090000_function_hygiene.sql).
revoke all on function public.bind_room_code(text, uuid) from public, anon;
revoke all on function public.room_code_status(text) from public, anon;
grant execute on function public.bind_room_code(text, uuid) to authenticated;
grant execute on function public.room_code_status(text) to authenticated;

-- The codes organizations have ALREADY printed. Without this, the first
-- account to bind a code after this ships would own it — and that could be a
-- stranger who read the sign, signing up before the church next opens its
-- console. Every permanent code saved to an organization's settings is bound
-- to that organization here; where two organizations saved the same code, the
-- older organization keeps it and the other is told at its next session.
insert into public.room_codes (code, church_id)
select distinct on (cfg.config ->> 'fixedRoomCode')
       cfg.config ->> 'fixedRoomCode', cfg.church_id
  from public.console_config cfg
  join public.churches c on c.id = cfg.church_id
 where cfg.config ->> 'fixedRoomCode' ~ '^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$'
 order by cfg.config ->> 'fixedRoomCode', c.created_at, c.id
on conflict (code) do nothing;
