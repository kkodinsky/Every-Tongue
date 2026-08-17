-- Which churches may run on the deployment's own provider keys.
--
-- This replaces the shared operator passphrase, whose only job was unlocking
-- those keys. A shared secret is the wrong shape for it: it cannot be revoked
-- for one church without breaking every church, it spreads by being told to
-- volunteers, and anyone holding it spends the deployment owner's money. In a
-- product where every church brings its own key, one leaked password was the
-- only thing that could still cost somebody else.
--
-- A flag on the church is revocable, per-church, and readable in one query on
-- the request that mints a credential. Default FALSE: a church that signs up
-- gets config sync and its own key, which is the deal the landing page states.
--
-- Azure is the reason this cannot simply become "everyone brings their own":
-- its key lives server-side and is exchanged for a short-lived token, so there
-- is no key for a church to bring.

alter table public.churches
  add column if not exists uses_builtin_keys boolean not null default false;

comment on column public.churches.uses_builtin_keys is
  'May mint credentials against the deployment''s own provider keys (OpenAI, Azure, Gemini). Off by default; granted deliberately, never by knowing a password.';

-- Read-only to the console, like every other column here: a church must not be
-- able to grant itself the owner's billing. Only the service role writes it.
