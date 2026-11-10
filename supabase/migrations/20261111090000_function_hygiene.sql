-- Function hygiene, from the 2026-11-11 review. Nothing here changes what a
-- signed-in operator can do.
--
-- 1. `revoke ... from public` does not reach `anon` on Supabase: the platform
--    grants EXECUTE on new functions in `public` to anon, authenticated and
--    service_role by default privileges. Both functions below depend on
--    auth.uid() and so return nothing useful to a signed-out caller today,
--    but "harmless because of how it happens to be written" is not a grant
--    worth keeping. The balance functions already revoke from anon; these two
--    now match.
revoke all on function public.current_user_church_ids() from anon;
revoke all on function public.create_church(text) from anon;

-- 2. A trigger function with no search_path resolves names through the
--    caller's. It only calls now(), but pinning it costs nothing and clears
--    Supabase's "function search path mutable" advisor.
alter function public.touch_updated_at() set search_path = public;
