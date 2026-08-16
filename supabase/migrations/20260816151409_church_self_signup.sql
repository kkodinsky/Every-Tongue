-- Let a church name itself.
--
-- Onboarding was a script run by whoever owns the deployment, with the secret
-- key. That is the right gate while churches arrive one at a time and someone
-- vets them, and the wrong one the moment a church in another country wants to
-- try this on a Wednesday afternoon.
--
-- The client still cannot INSERT into churches or memberships — those policies
-- stay read-only, because they decide who sees what. This function is the one
-- narrow exception: it runs as the definer, and it will only ever create a
-- church for the caller, exactly once.
--
-- Signing up does NOT unlock the deployment's own provider keys. Those still
-- need the operator passphrase, so an account created here is worth a config
-- that follows the church and nothing that costs anyone money.

create or replace function public.create_church(church_name text)
returns public.churches
language plpgsql
security definer
set search_path = public
as $$
declare
  created public.churches;
  trimmed text := trim(church_name);
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  -- One church per operator. Without this, a single account could create rows
  -- until the table is the attack: the function is reachable by anyone who can
  -- sign up, and the only thing standing behind it is that it does one job
  -- once. A volunteer who genuinely serves two churches gets a second
  -- membership added deliberately, which is a decision, not a side effect.
  if exists (select 1 from public.memberships where user_id = auth.uid()) then
    raise exception 'this account already belongs to a church' using errcode = '23505';
  end if;

  if trimmed = '' or length(trimmed) > 120 then
    raise exception 'a church name must be 1 to 120 characters' using errcode = '22023';
  end if;

  insert into public.churches (name) values (trimmed) returning * into created;
  insert into public.memberships (user_id, church_id) values (auth.uid(), created.id);
  return created;
end;
$$;

revoke all on function public.create_church(text) from public;
grant execute on function public.create_church(text) to authenticated;
