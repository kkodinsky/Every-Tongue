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
--
-- Binding is done by /api/signal alone (`bind-room`), as the service role. A
-- browser cannot bind a code by calling the database: the signalling function
-- is the one that knows whether another console is using a code right now,
-- and a code somebody else is using must not be bindable — otherwise anyone
-- could bind the random code on a church's screen and take the room the next
-- time its wifi dropped.

create table if not exists public.room_codes (
  code text primary key check (code ~ '^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$'),
  -- Null marks a DISPUTED code: two organizations had both saved it before
  -- bindings existed (see the backfill at the end). Nobody owns it and nobody
  -- can bind it until it is settled by hand; until then it opens for whoever
  -- claims it, exactly as it did before this migration.
  church_id uuid references public.churches (id) on delete cascade,
  created_at timestamptz not null default now(),
  -- The last time the organization's console opened a room on this code.
  -- Null for a code that was typed into Settings and never used.
  used_at timestamptz
);

create index if not exists room_codes_church_id_idx on public.room_codes (church_id);

alter table public.room_codes enable row level security;

-- Readable by the organization's members; written by nobody but the service
-- role, through bind_room_code.
revoke all on public.room_codes from anon, authenticated;
grant select on public.room_codes to authenticated;

drop policy if exists room_codes_read_own on public.room_codes;
create policy room_codes_read_own on public.room_codes
  for select to authenticated
  using (church_id in (select public.current_user_church_ids()));

-- Binds `room_code` to `church` on behalf of `member`. SERVICE ROLE ONLY:
-- called by /api/signal after it has verified the member's sign-in and that
-- no other console is using the code. `in_use` is true when a console is
-- opening a room on the code, false when it was only typed into Settings.
--
--   'bound'      the code is this organization's (now, or already)
--   'taken'      another organization bound it first
--   'disputed'   two organizations had saved it; settled by hand (see above)
--   'not_member' `member` does not belong to `church`
--   'bad_code'   not a room code
--
-- An organization cannot park codes without limit, and trying codes in
-- Settings cannot cost it a code it has used: it keeps the three codes its
-- sessions opened most recently, plus the two it typed most recently and
-- never used. Used codes are only ever dropped by a session opening a fourth.
create or replace function public.bind_room_code(room_code text, church uuid, member uuid, in_use boolean default false)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  bound_to uuid;
  existed boolean;
begin
  if member is null
     or not exists (select 1 from memberships m where m.user_id = member and m.church_id = church) then
    return 'not_member';
  end if;
  if room_code is null or room_code !~ '^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$' then
    return 'bad_code';
  end if;

  select true, r.church_id into existed, bound_to from room_codes r where r.code = room_code for update;
  if existed and bound_to is null then
    return 'disputed';
  end if;
  if existed and bound_to <> church then
    return 'taken';
  end if;

  insert into room_codes (code, church_id, used_at)
  values (room_code, church, case when in_use then now() end)
  on conflict (code) do update
    set used_at = case when in_use then now() else room_codes.used_at end
    where room_codes.church_id = excluded.church_id
  returning church_id into bound_to;

  -- Lost a race to another organization between the read and the write.
  if bound_to is null then
    return 'taken';
  end if;

  delete from room_codes r
   where r.church_id = church
     and r.code <> room_code
     and (
       (r.used_at is not null and r.code not in (
          select k.code from room_codes k
           where k.church_id = church and k.used_at is not null
           order by k.used_at desc, k.code limit 3))
       or
       (r.used_at is null and r.code not in (
          select k.code from room_codes k
           where k.church_id = church and k.used_at is null
           order by k.created_at desc, k.code limit 2))
     );
  return 'bound';
end;
$$;

-- Whose is `room_code`, as far as the caller is concerned? Asked by
-- /api/signal with the console's own token before a room is taken.
--
--   'free'   nobody has bound it (every random per-session code), or it is
--            disputed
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
    when exists (
      select 1 from room_codes r
        join memberships m on m.church_id = r.church_id
       where r.code = room_code and m.user_id = auth.uid()
    ) then 'yours'
    when exists (
      select 1 from room_codes r where r.code = room_code and r.church_id is not null
    ) then 'taken'
    else 'free'
  end;
$$;

-- Supabase grants EXECUTE on new functions to anon, authenticated and
-- service_role by default privileges, and `from public` does not reach those
-- (see 20261111090000_function_hygiene.sql).
revoke all on function public.bind_room_code(text, uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.bind_room_code(text, uuid, uuid, boolean) to service_role;
revoke all on function public.room_code_status(text) from public, anon;
grant execute on function public.room_code_status(text) to authenticated;

-- The codes organizations have ALREADY printed. Without this, the first
-- account to bind a code after this ships would own it — and that could be a
-- stranger who read the sign, signing up before the church next opens its
-- console. Every permanent code saved in exactly ONE organization's settings
-- is bound to that organization here, as in use.
--
-- A code saved by MORE than one organization is not given to any of them:
-- settings are writable by any member, so "who saved it" proves nothing (an
-- account could save a church's printed code the day before this runs), and
-- neither does which organization is older. It is recorded as disputed —
-- nobody's, unbindable, and open to whoever claims it, as it was yesterday —
-- until somebody who knows whose sign it is settles it (DEPLOY.md).
insert into public.room_codes (code, church_id, used_at)
select cfg.config ->> 'fixedRoomCode',
       case when count(*) = 1 then (array_agg(cfg.church_id))[1] end,
       case when count(*) = 1 then now() end
  from public.console_config cfg
 where cfg.config ->> 'fixedRoomCode' ~ '^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$'
 group by cfg.config ->> 'fixedRoomCode'
on conflict (code) do nothing;
