-- Billing: what an organization has paid for, kept in step with Stripe.
--
-- Stripe is the record of who paid; these columns are the copy the app reads,
-- written only by api/stripe-webhook.ts through the service-role functions
-- below (or by hand, for a sale outside Checkout: server/DEPLOY.md, Billing).
-- A member can READ them (churches_read_own) so the console can show the
-- plan; nothing here is writable from a browser.
--
-- What the plans give:
--   byok     $29/month   phone rooms + relay; translation on the org's own key
--   managed  $149/month  the same, plus 50 language-hours on each paid
--                        invoice (unused hours stay while there is a balance)
--   pass     $349 once   phone rooms + relay for 30 days, and 8 hours per
--                        language bought (2 included, +$79 each beyond)
--   hours    $50 once    10 more language-hours, for anyone
--   comp     —           set by hand: our own church, partners
--
-- And without paying, the trial: phone rooms (direct connections only — the
-- relay bills the owner) for 14 days from signup while the 30 included
-- minutes last.

alter table public.churches
  add column if not exists plan text check (plan in ('byok', 'managed', 'comp')),
  add column if not exists plan_status text,
  add column if not exists plan_period_end timestamptz,
  -- Set when the subscription first went past_due, cleared when it recovers.
  -- The grace is counted from here: Stripe moves the period forward at
  -- renewal whether or not the renewal was paid, so the period end says
  -- nothing about how long a card has been failing.
  add column if not exists plan_past_due_since timestamptz,
  -- Cancelled, effective at the end of the period: still active until then.
  add column if not exists plan_cancel_at_period_end boolean not null default false,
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

-- PAID access: a subscription in good standing, a card that started failing
-- under a week ago (Stripe retries for days, and an event should not go
-- silent over a retry), an open Event Pass, or comp. This is what the phone
-- relay needs, because the relay is billed to the owner.
create or replace function public.paid_access(c public.churches)
returns boolean
language sql
stable
set search_path = public
as $$
  select coalesce(c.plan = 'comp' and c.plan_status = 'active', false)
    or coalesce(c.plan in ('byok', 'managed') and (
         c.plan_status in ('active', 'trialing')
         or (c.plan_status = 'past_due' and c.plan_past_due_since > now() - interval '7 days')
       ), false)
    or coalesce(c.pass_until > now(), false);
$$;

-- May this organization's console open a phone room? Paid access, or the
-- trial: two weeks from signup while included time lasts (or before it has
-- been granted at all). Computed by Postgres so api/signal.ts and the console
-- read one answer; PostgREST exposes both as columns.
create or replace function public.room_access(c public.churches)
returns boolean
language sql
stable
set search_path = public
as $$
  select public.paid_access(c)
    or coalesce(c.created_at > now() - interval '14 days'
                and (not c.trial_granted or c.translation_seconds > 0), false);
$$;

grant execute on function public.paid_access(public.churches) to authenticated, service_role;
grant execute on function public.room_access(public.churches) to authenticated, service_role;

-- Stripe sends each event at least once, sometimes more. Every grant of time
-- is keyed here first, so a repeat is a no-op — and a refund can find exactly
-- what it is taking back.
create table if not exists public.billing_grants (
  key text primary key,
  church_id uuid not null references public.churches (id) on delete cascade,
  seconds integer not null,
  pass_days integer not null default 0,
  revoked_at timestamptz,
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
-- on the latest state). Only the subscription on file is written once one is
-- on file and live: a second one is the webhook's to cancel, and an old one's
-- cancellation must not end the current one. A comp organization is never
-- overwritten. Returns whether the row took this subscription.
create or replace function public.billing_sync_subscription(
  church uuid, subscription text, new_plan text, status text, period_end timestamptz,
  cancel_at_period_end boolean
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.churches
     set plan = new_plan,
         plan_status = status,
         plan_period_end = period_end,
         plan_cancel_at_period_end = coalesce(cancel_at_period_end, false),
         plan_past_due_since = case
           when status = 'past_due' then coalesce(plan_past_due_since, now())
           else null
         end,
         stripe_subscription_id = subscription
   where id = church
     and coalesce(plan, '') <> 'comp'
     and (
       stripe_subscription_id is null
       or stripe_subscription_id = subscription
       or coalesce(plan_status, '') not in ('active', 'trialing', 'past_due')
     );
  return found;
end;
$$;

-- Adds paid time, once per key. `pass_days` > 0 also opens phone rooms for
-- that many days from now (or from the end of a pass still open). Returns
-- whether this call granted anything.
create or replace function public.billing_grant(
  grant_key text, church uuid, seconds integer, pass_days integer
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.billing_grants (key, church_id, seconds, pass_days)
  values (grant_key, church, greatest(seconds, 0), greatest(pass_days, 0))
  on conflict (key) do nothing;
  if not found then
    return false;
  end if;
  update public.churches
     set translation_seconds = translation_seconds + greatest(seconds, 0),
         pass_until = case
           when pass_days > 0 then greatest(coalesce(pass_until, now()), now()) + make_interval(days => pass_days)
           else pass_until
         end
   where id = church;
  return true;
end;
$$;

-- Takes a grant back (a refund or a dispute): its seconds, as far as they are
-- still there, and an Event Pass's rooms from now on. Once per grant. A refund
-- can arrive BEFORE the purchase it refunds (Stripe does not order events):
-- then a revoked, empty row is left under the key, so the late grant finds
-- the key taken and gives nothing.
create or replace function public.billing_revoke(grant_key text, church uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  g public.billing_grants;
begin
  insert into public.billing_grants (key, church_id, seconds, pass_days, revoked_at)
  values (grant_key, church, 0, 0, now())
  on conflict (key) do nothing;
  if found then
    return true;
  end if;
  update public.billing_grants
     set revoked_at = now()
   where key = grant_key and revoked_at is null
  returning * into g;
  if not found then
    return false;
  end if;
  update public.churches
     set translation_seconds = greatest(translation_seconds - g.seconds, 0),
         pass_until = case when g.pass_days > 0 then least(pass_until, now()) else pass_until end
   where id = g.church_id;
  return true;
end;
$$;

revoke all on function public.billing_link_customer(uuid, text) from public, anon, authenticated;
revoke all on function public.billing_sync_subscription(uuid, text, text, text, timestamptz, boolean) from public, anon, authenticated;
revoke all on function public.billing_grant(text, uuid, integer, integer) from public, anon, authenticated;
revoke all on function public.billing_revoke(text, uuid) from public, anon, authenticated;
grant execute on function public.billing_link_customer(uuid, text) to service_role;
grant execute on function public.billing_sync_subscription(uuid, text, text, text, timestamptz, boolean) to service_role;
grant execute on function public.billing_grant(text, uuid, integer, integer) to service_role;
grant execute on function public.billing_revoke(text, uuid) to service_role;

-- The owner's own church, which has run the product since August (both of its
-- rows; checked 2026-11-08, when these were the only two organizations). Named
-- one by one: comp is decided by the owner, never by a date.
update public.churches
   set plan = 'comp', plan_status = 'active'
 where id in ('00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000')
   and plan is null;
