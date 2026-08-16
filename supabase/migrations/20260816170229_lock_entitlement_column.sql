-- A church may rename itself. It may not grant itself someone else's billing.
--
-- `churches_rename_own` is an UPDATE policy, and row-level security has no
-- opinion about COLUMNS — it decides which rows you may touch, not which
-- fields. The moment `uses_builtin_keys` became a column on that table, the
-- policy that exists so a typo can be corrected also let any signed-in church
-- PATCH itself onto the deployment owner's OpenAI account.
--
-- Column privileges are the mechanism RLS lacks. Revoke UPDATE wholesale and
-- grant it back on exactly the one field the console is allowed to write, so
-- the entitlement is writable only by the service role.

revoke update on public.churches from authenticated;
grant update (name) on public.churches to authenticated;
