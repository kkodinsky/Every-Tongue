/// Billing, the console's side: sends an organization to Stripe to pay, and to
/// Stripe's own page to manage what it pays for.
///
///   checkout — a Stripe Checkout page for one product (see PRODUCTS), for the
///              caller's organization. Returns { url } to send the browser to.
///   portal   — Stripe's customer portal (cards, invoices, cancelling), for an
///              organization that has paid before. Returns { url }.
///
/// Nothing is granted here. What a payment gives is applied only by
/// api/stripe-webhook.ts, on Stripe's signed word that it was paid; this file
/// only decides who may START a checkout and labels it with their
/// organization, so the webhook knows whose it is.
///
/// Who is asking is their Supabase access token, checked the same way as
/// api/gemini-token.ts: PostgREST rejects a bad one, and row-level security
/// returns only their own organization.
///
/// Inlined helpers, no imports: every file under api/ builds as its own
/// function, and a shared module without a handler breaks the bundle.

const OUTSIDE_TIMEOUT_MS = 8000;

/// What can be bought. `price` names the environment variable holding the
/// Stripe price id, so prices are changed in Stripe and Vercel, never here.
const PRODUCTS = {
  byok: { mode: "subscription", price: "STRIPE_PRICE_BYOK" },
  managed: { mode: "subscription", price: "STRIPE_PRICE_MANAGED" },
  pass: { mode: "payment", price: "STRIPE_PRICE_PASS" },
  hours: { mode: "payment", price: "STRIPE_PRICE_HOURS" },
} as const;
type Product = keyof typeof PRODUCTS;

/// An Event Pass carries two languages; each one beyond is its own line.
const PASS_LANGUAGES_INCLUDED = 2;
const PASS_LANGUAGES_MAX = 8;

/// A subscription in one of these states is still the organization's plan, so
/// a second one would bill twice for the same thing. (`unpaid` is not: it
/// opens nothing, and the way out of it is to choose a plan again.)
const LIVE_STATUSES = new Set(["active", "trialing", "past_due"]);
/// Stripe's minimum. A checkout page left open is a second subscription
/// waiting to happen; the webhook cancels one that gets through anyway.
const CHECKOUT_LIFETIME_SECONDS = 31 * 60;

function bad(error: string, status = 400): Response {
  return Response.json({ error }, { status });
}

type Org = {
  id: string;
  name: string;
  plan: string | null;
  planStatus: string | null;
  customer: string | null;
};

async function organizationOf(sb: { url: string; anon: string }, token: unknown): Promise<Org | null> {
  if (typeof token !== "string" || token.length < 20 || token.length > 4096) return null;
  const res = await fetch(
    `${sb.url}/rest/v1/memberships?select=church_id,churches(name,plan,plan_status,stripe_customer_id)&limit=1`,
    {
      headers: { apikey: sb.anon, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
    },
  );
  if (res.status === 401) return null;
  if (!res.ok) throw new Error("not_set_up");
  const rows = (await res.json()) as {
    church_id?: unknown;
    churches?: { name?: unknown; plan?: unknown; plan_status?: unknown; stripe_customer_id?: unknown } | null;
  }[];
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row || typeof row.church_id !== "string") return null;
  const c = row.churches ?? {};
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  return {
    id: row.church_id,
    name: str(c.name) ?? "",
    plan: str(c.plan),
    planStatus: str(c.plan_status),
    customer: str(c.stripe_customer_id),
  };
}

/// The signed-in person's email, for a first checkout's receipt. Null is fine:
/// Stripe Checkout then asks for it.
async function emailOf(sb: { url: string; anon: string }, token: string): Promise<string | null> {
  try {
    const res = await fetch(`${sb.url}/auth/v1/user`, {
      headers: { apikey: sb.anon, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { email?: unknown };
    return typeof body.email === "string" ? body.email : null;
  } catch {
    return null;
  }
}

/// Stripe's API takes form-encoded bodies with bracketed keys.
async function stripe(key: string, path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error("stripe_error");
  return body;
}

/// Whether this deployment sells plans (DEPLOY.md, "Billing is off by
/// default"). Only `true` turns it on. One variable for both sides: the
/// console reads VITE_BILLING_ENABLED at build time and this reads it at run
/// time (Vercel gives both the same env), so they cannot disagree.
function billingEnabled(): boolean {
  return process.env.VITE_BILLING_ENABLED?.trim().toLowerCase() === "true";
}

export async function POST(request: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return bad("bad_request");
  }
  const url = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
  const anon = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!url || !anon || !key) return bad("not_configured", 501);
  const sb = { url, anon };
  // Where Stripe sends the browser back to: this deployment's own console.
  const origin = new URL(request.url).origin;

  try {
    const action = body["action"];
    if (action !== "checkout" && action !== "portal") return bad("bad_action");
    // Billing off (the default) sells nothing, whatever keys are set. The
    // portal still opens: it sells nothing either, and it is how anyone with a
    // subscription from before the switch updates a card or cancels.
    if (action === "checkout" && !billingEnabled()) return bad("not_configured", 501);
    const org = await organizationOf(sb, body["auth"]);
    if (!org) return bad("not_signed_in", 401);

    if (action === "portal") {
      if (!org.customer) return bad("no_customer", 404);
      const session = await stripe(key, "billing_portal/sessions", {
        customer: org.customer,
        return_url: `${origin}/console`,
      });
      return typeof session["url"] === "string" ? Response.json({ url: session["url"] }) : bad("stripe_error", 502);
    }

    const product = body["product"];
    if (typeof product !== "string" || !(product in PRODUCTS)) return bad("bad_product");
    const spec = PRODUCTS[product as Product];
    const price = process.env[spec.price];
    if (!price) return bad("not_configured", 501);

    // One subscription per organization. A mid-period switch is done by the
    // owner by hand (server/DEPLOY.md), so no self-serve path can collect a
    // month's hours twice.
    // A comp organization has everything already, and a subscription would
    // overwrite the comp (and end it when cancelled).
    if (spec.mode === "subscription" && org.plan === "comp") return bad("complimentary", 409);
    if (spec.mode === "subscription" && org.plan && LIVE_STATUSES.has(org.planStatus ?? "")) {
      return bad("already_subscribed", 409);
    }

    let languages = PASS_LANGUAGES_INCLUDED;
    if (product === "pass" && body["languages"] !== undefined) {
      const n = body["languages"];
      if (typeof n !== "number" || !Number.isInteger(n) || n < PASS_LANGUAGES_INCLUDED || n > PASS_LANGUAGES_MAX) {
        return bad("bad_languages");
      }
      languages = n;
    }
    const extraPrice = process.env["STRIPE_PRICE_PASS_LANGUAGE"];
    if (product === "pass" && languages > PASS_LANGUAGES_INCLUDED && !extraPrice) return bad("not_configured", 501);

    const params: Record<string, string> = {
      mode: spec.mode,
      "line_items[0][price]": price,
      "line_items[0][quantity]": "1",
      client_reference_id: org.id,
      "metadata[org]": org.id,
      "metadata[product]": product,
      allow_promotion_codes: "true",
      expires_at: String(Math.floor(Date.now() / 1000) + CHECKOUT_LIFETIME_SECONDS),
      success_url: `${origin}/console?billing=done`,
      cancel_url: `${origin}/console?billing=cancelled`,
    };
    if (product === "pass") {
      params["metadata[languages]"] = String(languages);
      if (languages > PASS_LANGUAGES_INCLUDED) {
        params["line_items[1][price]"] = extraPrice!;
        params["line_items[1][quantity]"] = String(languages - PASS_LANGUAGES_INCLUDED);
      }
    }
    if (spec.mode === "subscription") {
      params["subscription_data[metadata][org]"] = org.id;
      params["subscription_data[metadata][product]"] = product;
    } else {
      params["payment_intent_data[metadata][org]"] = org.id;
    }
    if (org.customer) {
      params["customer"] = org.customer;
    } else {
      // A one-off payment makes no customer unless asked, and the portal (and
      // the next purchase) needs one.
      if (spec.mode === "payment") params["customer_creation"] = "always";
      const email = await emailOf(sb, body["auth"] as string);
      if (email) params["customer_email"] = email;
    }

    const session = await stripe(key, "checkout/sessions", params);
    return typeof session["url"] === "string" ? Response.json({ url: session["url"] }) : bad("stripe_error", 502);
  } catch (e) {
    if (e instanceof Error && e.message === "not_set_up") return bad("not_configured", 501);
    return bad("unavailable", 503);
  }
}
