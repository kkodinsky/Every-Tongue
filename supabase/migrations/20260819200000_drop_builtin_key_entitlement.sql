-- The built-in key is gone, and so is the entitlement that gated it.
--
-- `uses_builtin_keys` answered one question: may this church spend the
-- deployment owner's OpenAI or Gemini credit? On 2026-08-19 the console became
-- bring-your-own-key only — /api/client-secret, /api/gemini-token and
-- lib/churchAuth.ts were deleted, along with the server-side provider keys they
-- minted against. There is no longer a thing to be entitled to, so a column
-- that still says `true` for one row is a claim about a capability that no
-- longer exists, and the next person to read it would reasonably assume it
-- still meant something.
--
-- What an account is FOR now: carrying a church's console setup between
-- laptops. It grants no access to anything of ours, because we hold nothing a
-- church needs.

alter table public.churches
  drop column if exists uses_builtin_keys;

-- The column grant from 20260816170229_lock_entitlement_column.sql stays, and
-- deliberately so.
--
-- That migration revoked blanket UPDATE and granted back only `name`, because
-- row-level security has no opinion about columns: `churches_rename_own` let a
-- church PATCH any field on its own row, and the entitlement was one. Dropping
-- the entitlement removes today's exploit, not the shape that allowed it — the
-- next sensitive column added to this table would be writable by every signed-in
-- church again the moment it existed. Keeping the grant narrow means that column
-- has to be granted on purpose.
--
-- Restated rather than assumed, so the invariant survives a migration squash.
revoke update on public.churches from authenticated;
grant update (name) on public.churches to authenticated;
