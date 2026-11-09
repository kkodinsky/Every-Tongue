/// Stripe → this deployment: the only place a payment turns into something an
/// organization can use. Configure in Stripe (Developers → Webhooks) with the
/// endpoint https://<domain>/api/stripe-webhook and these events:
///
///   checkout.session.completed, checkout.session.async_payment_succeeded
///   customer.subscription.created, .updated, .deleted
///   invoice.paid
///   charge.refunded, charge.dispute.created
///
/// Every request is checked against STRIPE_WEBHOOK_SECRET (Stripe's signature
/// scheme: HMAC-SHA256 over "<timestamp>.<raw body>", five minutes' tolerance)
/// before anything in it is believed. Then:
///
///   - a subscription is RE-READ from Stripe rather than taken from the event,
///     so events that arrive late or out of order still leave the newest state;
///   - every grant of time is keyed (the Checkout session, or the invoice) and
///     applied once, however many times Stripe delivers it;
///   - a full refund or a dispute of a one-off purchase takes its grant back;
///   - a SECOND live subscription for one organization (two checkout tabs) is
///     cancelled at once, so nobody pays twice for one plan.
///
/// A failure on our side answers 500, so Stripe retries; the keys make the
/// retry safe. An event this file does not act on answers 200, so Stripe stops.
///
/// Inlined helpers, no imports: every file under api/ builds as its own
/// function, and a shared module without a handler breaks the bundle.

const OUTSIDE_TIMEOUT_MS = 8000;
const SIGNATURE_TOLERANCE_SECONDS = 300;

/// What each purchase gives, in seconds of one-language translation.
const LANGUAGE_HOUR = 3600;
/// Managed: 25 hours of events a month in two languages, on each paid invoice.
const MANAGED_MONTHLY_SECONDS = 50 * LANGUAGE_HOUR;
/// Event Pass: up to 8 hours, per language bought (two included).
const PASS_HOURS_PER_LANGUAGE = 8;
const PASS_DAYS = 30;
/// A pack of extra language-hours.
const HOURS_PACK_SECONDS = 10 * LANGUAGE_HOUR;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bad(error: string, status = 400): Response {
  return Response.json({ error }, { status });
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/// Stripe-Signature: "t=<unix seconds>,v1=<hex>[,v1=<hex>…]" (several v1 while
/// a secret is being rolled). Any one matching v1 is enough.
async function signatureValid(header: string | null, payload: string, secret: string, now: number): Promise<boolean> {
  if (!header) return false;
  let timestamp = NaN;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2);
    if (k === "t") timestamp = Number(v);
    if (k === "v1" && v) signatures.push(v);
  }
  if (!Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(now - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = hex(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(`${timestamp}.${payload}`)));
  return signatures.some((s) => sameString(s, expected));
}

type Env = { sbUrl: string; service: string; stripeKey: string };

async function rpc(env: Env, fn: string, args: object): Promise<unknown> {
  const res = await fetch(`${env.sbUrl}/rest/v1/rpc/${fn}`, {
    method: "POST",
    // A new-style secret key (sb_secret_…) goes in `apikey` alone; a legacy
    // service_role JWT (eyJ…) needs the Bearer header too.
    headers: {
      apikey: env.service,
      ...(env.service.startsWith("eyJ") ? { Authorization: `Bearer ${env.service}` } : {}),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`rpc_${fn}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function stripeGet(env: Env, path: string): Promise<Record<string, unknown>> {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${env.stripeKey}` },
    signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error("stripe_error");
  return (await res.json()) as Record<string, unknown>;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
/// An expandable Stripe field is either an id or the object itself.
const idOf = (v: unknown): string | null => str(v) ?? str(obj(v)["id"]);

/// Which of our plans a subscription is: by its price, which is what was
/// actually charged; failing that (a price since replaced in Vercel, for
/// subscribers still on the old one), by the product we wrote at checkout.
function planOf(subscription: Record<string, unknown>): "byok" | "managed" | null {
  const items = obj(subscription["items"])["data"];
  const first = Array.isArray(items) ? obj(items[0]) : {};
  const price = idOf(first["price"]);
  if (price && price === process.env.STRIPE_PRICE_BYOK) return "byok";
  if (price && price === process.env.STRIPE_PRICE_MANAGED) return "managed";
  const product = obj(subscription["metadata"])["product"];
  return product === "byok" || product === "managed" ? product : null;
}

const LIVE = new Set(["active", "trialing", "past_due"]);

/// When the current paid period ends. On the subscription in older API
/// versions, on its items in newer ones.
function periodEndOf(subscription: Record<string, unknown>): string | null {
  const items = obj(subscription["items"])["data"];
  const first = Array.isArray(items) ? obj(items[0]) : {};
  const seconds = subscription["current_period_end"] ?? first["current_period_end"];
  return typeof seconds === "number" ? new Date(seconds * 1000).toISOString() : null;
}

async function stripePost(env: Env, path: string, params: Record<string, string> = {}, method = "POST"): Promise<void> {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.stripeKey}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error("stripe_error");
}

type Synced = { subscription: Record<string, unknown>; outcome: string };

/// Reads the subscription fresh and writes it to the organization it names.
/// Returns it with what the database made of it (billing_sync_subscription):
/// `taken` and `stale` both mean it IS that organization's plan. A live one
/// that lost to another plan on file (`other`) is a duplicate — two checkout
/// tabs — and is cancelled here so it never bills again. A comp organization's
/// subscription is left alone, for the owner to cancel.
async function syncSubscription(env: Env, id: string): Promise<Synced | null> {
  // Taken BEFORE the read: a write carries the moment its data was current,
  // and the database refuses one older than what it already holds.
  const readAt = new Date().toISOString();
  const subscription = await stripeGet(env, `subscriptions/${encodeURIComponent(id)}`);
  const metadata = obj(subscription["metadata"]);
  const org = str(metadata["org"]);
  const plan = planOf(subscription);
  if (!org || !UUID.test(org) || !plan) return null;
  const customer = idOf(subscription["customer"]);
  const status = str(subscription["status"]) ?? "unknown";
  const outcome = String(
    await rpc(env, "billing_sync_subscription", {
      church: org,
      subscription: id,
      new_plan: plan,
      status,
      period_end: periodEndOf(subscription),
      cancel_at_period_end: subscription["cancel_at_period_end"] === true,
      customer,
      read_at: readAt,
    }),
  );
  if (outcome === "taken" || outcome === "stale") {
    // A plan switched by hand (a new price on the same subscription) leaves
    // the product written at checkout behind. Brought up to date here, so it
    // still names the right plan once that price is itself replaced.
    if (outcome === "taken" && metadata["product"] !== plan) {
      await stripePost(env, `subscriptions/${encodeURIComponent(id)}`, { "metadata[product]": plan });
    }
    return { subscription, outcome };
  }
  if (outcome === "comp" && LIVE.has(status)) {
    console.error(
      `[billing] org ${org} is complimentary but subscription ${id} is still ${status}; cancel it in Stripe if it should not bill`,
    );
  } else if (outcome === "other" && LIVE.has(status)) {
    await stripePost(env, `subscriptions/${encodeURIComponent(id)}`, {}, "DELETE");
    // Its first payment still needs refunding by hand; say so where the owner
    // looks (Vercel logs), with what to search for in Stripe.
    console.error(`[billing] cancelled duplicate subscription ${id} for org ${org}; refund its first invoice in Stripe`);
  }
  return null;
}

/// The Checkout session a payment came from, and its organization, for
/// taking its grant back.
async function sessionOfPayment(env: Env, paymentIntent: string): Promise<{ id: string; org: string } | null> {
  const list = await stripeGet(env, `checkout/sessions?payment_intent=${encodeURIComponent(paymentIntent)}&limit=1`);
  const data = list["data"];
  const session = Array.isArray(data) ? obj(data[0]) : {};
  const id = str(session["id"]);
  const org = str(obj(session["metadata"])["org"]) ?? str(session["client_reference_id"]);
  return id && org && UUID.test(org) ? { id, org } : null;
}

async function handle(env: Env, event: Record<string, unknown>): Promise<void> {
  const type = str(event["type"]);
  const object = obj(obj(event["data"])["object"]);

  switch (type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const org = str(obj(object["metadata"])["org"]) ?? str(object["client_reference_id"]);
      if (!org || !UUID.test(org)) return;
      // A subscription's customer is recorded only if that subscription is
      // the one the organization keeps (syncSubscription), never from a
      // second checkout tab's session.
      if (object["mode"] === "subscription") {
        const subscription = idOf(object["subscription"]);
        if (subscription) await syncSubscription(env, subscription);
        return;
      }
      const customer = idOf(object["customer"]);
      if (customer) await rpc(env, "billing_link_customer", { church: org, customer });
      // A bank transfer or similar completes the session unpaid and pays
      // later (async_payment_succeeded). Nothing is given until it is paid —
      // or needs no payment (a 100% promotion code the owner handed out).
      const paid = object["payment_status"] === "paid" || object["payment_status"] === "no_payment_required";
      if (object["mode"] !== "payment" || !paid) return;
      const sessionId = str(object["id"]);
      if (!sessionId) return;
      const metadata = obj(object["metadata"]);
      const product = str(metadata["product"]);
      if (product === "pass") {
        const languages = Number(metadata["languages"]);
        const n = Number.isInteger(languages) && languages >= 2 && languages <= 8 ? languages : 2;
        await rpc(env, "billing_grant", {
          grant_key: `checkout:${sessionId}`,
          church: org,
          seconds: n * PASS_HOURS_PER_LANGUAGE * LANGUAGE_HOUR,
          pass_days: PASS_DAYS,
        });
      } else if (product === "hours") {
        await rpc(env, "billing_grant", {
          grant_key: `checkout:${sessionId}`,
          church: org,
          seconds: HOURS_PACK_SECONDS,
          pass_days: 0,
        });
      }
      return;
    }

    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const id = str(object["id"]);
      if (id) await syncSubscription(env, id);
      return;
    }

    case "invoice.paid": {
      // Only a NEW subscription's first invoice and each renewal carry the
      // month's hours. A mid-period change (subscription_update) does not, or
      // switching plans back and forth would mint a month each time.
      const reason = str(object["billing_reason"]);
      if (reason !== "subscription_create" && reason !== "subscription_cycle") return;
      const invoiceId = str(object["id"]);
      const subscriptionId =
        idOf(object["subscription"]) ??
        idOf(obj(obj(object["parent"])["subscription_details"])["subscription"]);
      if (!invoiceId || !subscriptionId) return;
      const synced = await syncSubscription(env, subscriptionId);
      if (!synced || planOf(synced.subscription) !== "managed") return;
      const subscription = synced.subscription;
      const org = str(obj(subscription["metadata"])["org"])!;
      // Added, not topped up to a ceiling: the balance also holds hours bought
      // separately, and a ceiling would quietly eat those.
      await rpc(env, "billing_grant", {
        grant_key: `invoice:${invoiceId}`,
        church: org,
        seconds: MANAGED_MONTHLY_SECONDS,
        pass_days: 0,
      });
      return;
    }

    // A one-off purchase refunded in full, or disputed: its hours (as far as
    // they are unspent) and its Event Pass rooms go. A partial refund is a
    // goodwill gesture and leaves the grant alone. Subscription refunds are
    // the owner's call, by hand.
    case "charge.refunded":
    case "charge.dispute.created": {
      if (type === "charge.refunded" && object["refunded"] !== true) return;
      const paymentIntent = idOf(object["payment_intent"]);
      if (!paymentIntent) return;
      const session = await sessionOfPayment(env, paymentIntent);
      if (session) await rpc(env, "billing_revoke", { grant_key: `checkout:${session.id}`, church: session.org });
      return;
    }
  }
}

export async function POST(request: Request): Promise<Response> {
  const sbUrl = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!sbUrl || !service || !stripeKey || !secret) return bad("not_configured", 501);

  const payload = await request.text();
  const valid = await signatureValid(
    request.headers.get("stripe-signature"),
    payload,
    secret,
    Math.floor(Date.now() / 1000),
  );
  if (!valid) return bad("bad_signature", 400);

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return bad("bad_request");
  }
  try {
    await handle({ sbUrl, service, stripeKey }, event);
    return Response.json({ received: true });
  } catch {
    // Ours to fix, and Stripe retries for three days; every grant is keyed, so
    // the retry cannot double anything.
    return bad("unavailable", 500);
  }
}
