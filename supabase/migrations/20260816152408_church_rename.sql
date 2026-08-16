-- Let a church fix its own name.
--
-- Naming happens once, in a hurry, on a console someone is still learning —
-- so a typo is the normal case, not the exceptional one, and the name is what
-- every operator reads on the Setup screen from then on.
--
-- An UPDATE policy rather than another security-definer function: unlike
-- creating a church, renaming decides nothing about who has access. A member
-- editing their own church's display name is exactly the kind of write the
-- console should be able to make with the key it already ships.

create policy churches_rename_own on public.churches
  for update to authenticated
  using (id in (select public.current_user_church_ids()))
  with check (id in (select public.current_user_church_ids()));
