-- Billing: what an organization has paid for, kept in step with Stripe.
--
-- Stripe is the record of who paid; these columns are the copy the app reads,
-- written only by api/stripe-webhook.ts through the service-role functions
-- below. A member can READ them (churches_read_own) so the console can show
-- the plan; nothing here is writable from a browser.
--
-- What the plans give (see server/DEPLOY.md, "Billing"):
--   byok     $29/month   phone rooms + relay; translation on the org's own key
--   managed  $149/month  the same, plus 50 language-hours a month of included
--                        translation (refilled on each paid invoice; unused
--                        hours roll over for one month)
--   pass     $349 once   phone rooms for 30 days + 16 language-hours (8 hours
--                        in 2 languages), +8 language-hours per extra language
--   hours    $50 once    10 more language-hours, on any plan
--   comp     —           set by hand: our own church, partners
--
-- And without paying, the trial: phone rooms for 14 days from signup while the
-- 30 included minutes last (granted on first use, api/gemini-token.ts).

alter table public.churches
  add column if not exists plan text check (plan in ('byok', 'managed', 'comp')),
  add column if not exists plan_status text,
  add column if not exists plan_period_end timestamptz,
  add column if not exists pass_until timestamptz,
  add column if not exists stripe_customer_id text unique,
  add column if not exists stripe_subscription_id text;

comment on column public.churches.plan is
  'The subscription this organization holds (byok, managed) or comp. Written only by the Stripe webhook (service role) or by hand.';

-- Organizations are created only through create_church(), which sets the name
-- and nothing else. RLS already refuses a direct insert (there is no insert
-- policy); the grant goes too, so a policy added later cannot open the billing
-- columns to a browser by accident.
revoke insert on public.churches from anon, authenticated;
revoke update on public.churches from authenticated;
grant update (name) on public.churches to authenticated;

-- May this organization's console open a phone room? Computed by Postgres so
-- the server (api/signal.ts) and the console read one answer. PostgREST
-- exposes it as a column: churches(room_access).
create or replace function public.room_access(c public.churches)
returns boolean
language sql
stable
set search_path = public
as $$
  -- coalesce: a missing date or plan is "no", never NULL.
  select coalesce(
    -- A subscription in good standing, or one whose card just failed: Stripe
    -- retries for days, and an event should not go silent over a retry.
    (c.plan is not null and (
      c.plan_status in ('active', 'trialing')
      or (c.plan_status = 'past_due' and c.plan_period_end > now() - interval '7 days')
    )), false)
    or coalesce(c.pass_until > now(), false)
    -- The trial: two weeks from signup, while included time lasts (or before
    -- it has been granted at all).
    or (c.created_at > now() - interval '14 days' and (not c.trial_granted or c.translation_seconds > 0));
$$;

grant execute on function public.room_access(public.churches) to authenticated, service_role;

-- Stripe sends each event at least once, sometimes more. Every grant of time
-- is keyed here first, so a repeat is a no-op.
create table if not exists public.billing_grants (
  key text primary key,
  church_id uuid not null references public.churches (id) on delete cascade,
  seconds integer not null,
  created_at timestamptz not null default now()
);
alter table public.billing_grants enable row level security;
revoke all on public.billing_grants from anon, authenticated;

-- Records the Stripe customer for an organization (first checkout).
create or replace function public.billing_link_customer(church uuid, customer text)
returns void
language sql
security definer
set search_path = public
as $$
  update public.churches
     set stripe_customer_id = customer
   where id = church and (stripe_customer_id is null or stripe_customer_id = customer);
$$;

-- The subscription as Stripe reports it NOW (the webhook re-reads it rather
-- than trusting the event's copy, so events arriving out of order still end
-- on the latest state). A finished subscription that is not the one on file
-- is ignored: an old one's cancellation must not end a newer one.
create or replace function public.billing_sync_subscription(
  church uuid, subscription text, new_plan text, status text, period_end timestamptz
)
returns void
language sql
security definer
set search_path = public
as $$
  update public.churches
     set plan = new_plan,
         plan_status = status,
         plan_period_end = period_end,
         stripe_subscription_id = subscription
   where id = church
     and (
       stripe_subscription_id is null
       or stripe_subscription_id = subscription
       or status in ('active', 'trialing', 'past_due')
     );
$$;

-- Adds paid time, once per key. `mode` 'add' adds the seconds; 'refill' is the
-- Managed monthly allowance: adds them, but holds the balance to two months'
-- worth at most (and never takes any away). `pass_days` > 0 also opens phone
-- rooms for that many days. Returns whether this call granted anything.
create or replace function public.billing_grant(
  grant_key text, church uuid, seconds integer, mode text, pass_days integer
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.billing_grants (key, church_id, seconds)
  values (grant_key, church, greatest(seconds, 0))
  on conflict (key) do nothing;
  if not found then
    return false;
  end if;
  update public.churches
     set translation_seconds = case
           when mode = 'refill' then greatest(
             translation_seconds,
             least(translation_seconds + greatest(seconds, 0), 2 * greatest(seconds, 0))
           )
           else translation_seconds + greatest(seconds, 0)
         end,
         pass_until = case
           when pass_days > 0 then greatest(coalesce(pass_until, now()), now()) + make_interval(days => pass_days)
           else pass_until
         end
   where id = church;
  return true;
end;
$$;

revoke all on function public.billing_link_customer(uuid, text) from public, anon, authenticated;
revoke all on function public.billing_sync_subscription(uuid, text, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.billing_grant(text, uuid, integer, text, integer) from public, anon, authenticated;
grant execute on function public.billing_link_customer(uuid, text) to service_role;
grant execute on function public.billing_sync_subscription(uuid, text, text, text, timestamptz) to service_role;
grant execute on function public.billing_grant(text, uuid, integer, text, integer) to service_role;

-- Everyone who was using the product before billing existed keeps it.
update public.churches
   set plan = 'comp', plan_status = 'active'
 where created_at < '2026-11-08' and plan is null;
