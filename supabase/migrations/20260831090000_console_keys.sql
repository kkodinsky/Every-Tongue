-- Where a church's provider API keys live when it wants them on more than one
-- laptop.
--
-- Until now they lived only in the browser that typed them, and that was the
-- right default rather than an oversight: a key spends the church's money, and
-- a table of them is the thing an attacker with read access would come for.
-- The cost was real though. A volunteer signing in on a fresh machine got the
-- church's whole desk back except the one field without which nothing runs,
-- and had to find and paste a 39-character secret an hour before a service.
--
-- WHAT IS STORED HERE CANNOT BE READ BY THIS DEPLOYMENT. The console seals the
-- keys in the browser with AES-GCM under a passphrase the church chooses, and
-- only the ciphertext is sent. The server has no passphrase, no derived key,
-- and no way to obtain either: a full dump of this table is a pile of random
-- bytes. That is the only arrangement under which holding these at all is an
-- improvement on making somebody retype them, because it keeps true the claim
-- the whole bring-your-own-key design rests on — the key goes from the browser
-- to the provider, and nowhere else.
--
-- Its own table rather than a column on console_config, deliberately. That row
-- is ordinary settings, and someday somebody will have a good reason to widen
-- who can read it (a shared template, a support tool, a diagnostic export).
-- Secrets must not silently ride along on that decision.

create table if not exists public.console_keys (
  church_id uuid primary key references public.churches (id) on delete cascade,
  -- Opaque to the server. The console writes a small JSON envelope,
  -- { v: 1, kdf: <PBKDF2 rounds>, salt, iv, data }, the last three base64;
  -- `data` is the AES-GCM ciphertext of the key list. The format is the
  -- console's business (see web/src/lib/keyVault.ts, which versions it so an
  -- older blob stays readable). Postgres is a courier here, not a participant.
  sealed text not null,
  updated_at timestamptz not null default now()
);

alter table public.console_keys enable row level security;

-- Same shape as console_config's: a member of the church, and nobody else.
-- Belt and braces on top of the encryption, not instead of it — the ciphertext
-- is what makes a policy mistake survivable, and the policy is what makes the
-- ciphertext hard to get at in the first place.
create policy console_keys_read_own on public.console_keys
  for select to authenticated
  using (church_id in (select public.current_user_church_ids()));

create policy console_keys_write_own on public.console_keys
  for update to authenticated
  using (church_id in (select public.current_user_church_ids()))
  with check (church_id in (select public.current_user_church_ids()));

create policy console_keys_insert_own on public.console_keys
  for insert to authenticated
  with check (church_id in (select public.current_user_church_ids()));

-- A church that turns key sync off must be able to take the ciphertext away
-- rather than leave it sitting there forever; console_config has no delete
-- policy because settings have no equivalent "stop holding this" request.
create policy console_keys_delete_own on public.console_keys
  for delete to authenticated
  using (church_id in (select public.current_user_church_ids()));

drop trigger if exists console_keys_touch on public.console_keys;
create trigger console_keys_touch
  before update on public.console_keys
  for each row execute function public.touch_updated_at();
