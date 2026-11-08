-- May this organization's console use the phone relay (Cloudflare TURN)?
--
-- The relay is billed to whoever owns this deployment, and accounts are free
-- to create with no email round trip, so "signed in" is not a gate on it. This
-- flag is: off for everyone, switched on by the owner for an organization that
-- is paying (or that the owner chooses to carry), and read by api/signal.ts
-- before it hands out any relay credentials.
--
-- Only the service role writes it. The lesson of 20260816170229 applies
-- unchanged: RLS has no opinion about columns, and `churches_rename_own` is an
-- UPDATE policy, so a column on this table is writable by its own church unless
-- the column grant says otherwise. That grant is still `update (name)` only
-- (re-asserted below, so this migration does not depend on history), which
-- means this column is not writable by `authenticated`. Rows are created only
-- through create_church(), which sets name alone, so the default holds there
-- too.

alter table public.churches
  add column if not exists relay_enabled boolean not null default false;

comment on column public.churches.relay_enabled is
  'May this organization''s console use the phone relay (Cloudflare TURN), billed to the deployment owner. Off by default; set only with the service role.';

revoke update on public.churches from authenticated;
grant update (name) on public.churches to authenticated;
