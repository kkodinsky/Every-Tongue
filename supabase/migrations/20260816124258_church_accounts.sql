-- Church accounts: identity for the operator console.
--
-- The console was built for one church, with its configuration in one laptop's
-- localStorage and one shared passphrase unlocking the server's API keys. Both
-- of those break as soon as a second church runs it: the passphrase is a
-- credential nobody can rotate without breaking everyone, and PRODUCT.md's
-- operator "is sometimes not the same person two weeks running" — so a new
-- volunteer on a new laptop starts from nothing.
--
-- A church is the tenant. A user belongs to one or more churches. The console's
-- configuration belongs to the church, not to the browser that typed it.

create table if not exists public.churches (
  id uuid primary key default gen_random_uuid(),
  -- As the church calls itself. Shown in the console so an operator can see
  -- whose desk they are signed in to.
  name text not null check (length(trim(name)) between 1 and 120),
  created_at timestamptz not null default now()
);

-- Which operators may run which church's console. A table rather than a claim
-- baked into the user's metadata: a volunteer joining or leaving is an ordinary
-- row change, and a stale JWT can never carry a membership that has been
-- revoked.
create table if not exists public.memberships (
  user_id uuid not null references auth.users (id) on delete cascade,
  church_id uuid not null references public.churches (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, church_id)
);

create index if not exists memberships_church_id_idx on public.memberships (church_id);

-- The console's settings, held for the church instead of for the browser.
--
-- One JSONB blob rather than a column per setting, deliberately: the console's
-- settings change with almost every release (engines, channel slots, glossary,
-- gate floor), and a migration per checkbox would make the schema the slowest
-- part of shipping. The console owns the shape and validates on read; this
-- table owns who may see it.
create table if not exists public.console_config (
  church_id uuid primary key references public.churches (id) on delete cascade,
  config jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- The church codes a printed QR can point at, claimed so two churches cannot
-- silently land on the same one. Rooms are a single global namespace on
-- /api/signal, and with permanent codes a collision would be permanent: two
-- consoles polling one room, each stealing the other's listeners' offers, with
-- nothing on either screen saying so.
create table if not exists public.room_codes (
  code text primary key check (code ~ '^[ABCDEFGHJKLMNPQRTWXY3456789]{6}$'),
  church_id uuid not null references public.churches (id) on delete cascade,
  created_at timestamptz not null default now()
);

create index if not exists room_codes_church_id_idx on public.room_codes (church_id);

-- Which churches the caller belongs to.
--
-- SECURITY DEFINER so the policies below can consult memberships without
-- re-entering memberships' own policy — the recursion that otherwise makes
-- every one of these tables unreadable.
create or replace function public.current_user_church_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select church_id from public.memberships where user_id = auth.uid();
$$;

revoke all on function public.current_user_church_ids() from public;
grant execute on function public.current_user_church_ids() to authenticated;

alter table public.churches enable row level security;
alter table public.memberships enable row level security;
alter table public.console_config enable row level security;
alter table public.room_codes enable row level security;

-- Read-only from the client throughout. Creating a church, adding a member, and
-- claiming a room code all go through the server (service role), because each
-- one is a decision about who gets access — not something a console should be
-- able to do with the key it ships to every browser.
create policy churches_read_own on public.churches
  for select to authenticated
  using (id in (select public.current_user_church_ids()));

create policy memberships_read_own on public.memberships
  for select to authenticated
  using (user_id = auth.uid());

create policy console_config_read_own on public.console_config
  for select to authenticated
  using (church_id in (select public.current_user_church_ids()));

-- Config is the one thing the console itself writes: it is the operator's own
-- settings, and a round trip through the server would buy nothing.
create policy console_config_write_own on public.console_config
  for update to authenticated
  using (church_id in (select public.current_user_church_ids()))
  with check (church_id in (select public.current_user_church_ids()));

create policy console_config_insert_own on public.console_config
  for insert to authenticated
  with check (church_id in (select public.current_user_church_ids()));

create policy room_codes_read_own on public.room_codes
  for select to authenticated
  using (church_id in (select public.current_user_church_ids()));

-- updated_at is the console's own staleness check when two laptops are open on
-- the same church, so it must not depend on either of them setting it.
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists console_config_touch on public.console_config;
create trigger console_config_touch
  before update on public.console_config
  for each row execute function public.touch_updated_at();
