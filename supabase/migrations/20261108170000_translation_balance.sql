-- Included translation time: the trial, the Event Pass and the Managed plan.
--
-- An organization with its own Google key never touches any of this. One
-- without a key translates on the deployment's key, and that is billed to the
-- owner, so it draws on a balance kept here in seconds of one-language
-- translation (an hour in two languages is 7,200).
--
-- Every write goes through the functions below, and only the service role can
-- call them — api/gemini-token.ts, holding the service key. A member can READ
-- the balance (churches_read_own) so the console can show what is left; the
-- column grant stays `update (name)`, so nobody can write it from a browser.
--
-- The trial is granted on first use, not on signup, so an account that never
-- translates costs nothing; `trial_granted` makes it once per organization.

alter table public.churches
  add column if not exists translation_seconds integer not null default 0
    check (translation_seconds >= 0),
  add column if not exists trial_granted boolean not null default false;

comment on column public.churches.translation_seconds is
  'Included translation time left, in seconds of one-language translation, on the deployment''s Gemini key. Written only through debit_translation / credit_translation / grant_translation_trial (service role).';

revoke update on public.churches from authenticated;
grant update (name) on public.churches to authenticated;

-- Takes up to `wanted` seconds from the balance and returns how many it took.
-- One statement, so two feeds asking at once cannot spend the same seconds.
create or replace function public.debit_translation(church uuid, wanted integer)
returns integer
language sql
security definer
set search_path = public
as $$
  with before as (
    select translation_seconds as had from public.churches where id = church for update
  ), taken as (
    update public.churches c
       set translation_seconds = c.translation_seconds - least(greatest(wanted, 0), b.had)
      from before b
     where c.id = church
    returning least(greatest(wanted, 0), b.had) as granted
  )
  select coalesce((select granted from taken), 0);
$$;

-- Gives seconds back. Used only by the server, for a slice it took and then
-- could not deliver a token for — never on a client's word (no refunds).
create or replace function public.credit_translation(church uuid, seconds integer)
returns void
language sql
security definer
set search_path = public
as $$
  update public.churches
     set translation_seconds = translation_seconds + greatest(seconds, 0)
   where id = church;
$$;

-- The trial, once per organization. Returns whether it was granted now.
create or replace function public.grant_translation_trial(church uuid, seconds integer)
returns boolean
language sql
security definer
set search_path = public
as $$
  with granted as (
    update public.churches
       set translation_seconds = translation_seconds + greatest(seconds, 0),
           trial_granted = true
     where id = church and not trial_granted
    returning 1
  )
  select exists (select 1 from granted);
$$;

revoke all on function public.debit_translation(uuid, integer) from public, anon, authenticated;
revoke all on function public.credit_translation(uuid, integer) from public, anon, authenticated;
revoke all on function public.grant_translation_trial(uuid, integer) from public, anon, authenticated;
grant execute on function public.debit_translation(uuid, integer) to service_role;
grant execute on function public.credit_translation(uuid, integer) to service_role;
grant execute on function public.grant_translation_trial(uuid, integer) to service_role;
