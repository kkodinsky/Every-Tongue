import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./stripe-webhook";

const SECRET = "whsec_test_secret";
const ORG = "c0ffee00-0000-4000-8000-000000000001";

async function sign(payload: string, t = Math.floor(Date.now() / 1000), secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  return `t=${t},v1=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function deliver(event: unknown, opts: { header?: string; t?: number } = {}): Promise<Response> {
  const payload = JSON.stringify(event);
  return POST(
    new Request("https://example.com/api/stripe-webhook", {
      method: "POST",
      headers: { "stripe-signature": opts.header ?? (await sign(payload, opts.t)) },
      body: payload,
    }),
  );
}

/// Stripe's API (subscriptions read back) and Supabase's RPCs, by URL.
function world(
  subscription: Record<string, unknown> = {},
  opts: { rpcFails?: boolean; sync?: string; sessions?: unknown[] } = {},
) {
  const rpcs: { fn: string; args: Record<string, unknown> }[] = [];
  const stripeCalls: string[] = [];
  const stripeWrites: { method: string; url: string; body?: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://api.stripe.com/v1/checkout/sessions?")) {
        stripeCalls.push(url);
        return new Response(JSON.stringify({ data: opts.sessions ?? [] }));
      }
      if (url.startsWith("https://api.stripe.com/") && init?.method && init.method !== "GET") {
        stripeWrites.push({ method: init.method, url, ...(init.body ? { body: String(init.body) } : {}) });
        return new Response("{}");
      }
      if (url.startsWith("https://api.stripe.com/")) {
        stripeCalls.push(url);
        return new Response(
          JSON.stringify({
            id: "sub_1",
            status: "active",
            customer: "cus_1",
            metadata: { org: ORG, product: "managed" },
            items: { data: [{ price: { id: "price_managed" }, current_period_end: 1_900_000_000 }] },
            ...subscription,
          }),
        );
      }
      if (url.includes("/rest/v1/rpc/")) {
        if (opts.rpcFails) return new Response("no", { status: 500 });
        const fn = url.split("/").pop()!;
        rpcs.push({ fn, args: JSON.parse(String(init?.body)) });
        if (fn === "billing_sync_subscription") return new Response(JSON.stringify(opts.sync ?? "taken"));
        if (fn === "billing_link_customer") return new Response("");
        return new Response("true");
      }
      return new Response("unexpected", { status: 500 });
    }),
  );
  return { rpcs, stripeCalls, stripeWrites };
}

beforeEach(() => {
  process.env.VITE_SUPABASE_URL = "https://sb.example.com";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_x";
  process.env.STRIPE_SECRET_KEY = "sk_test_x";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_BYOK = "price_byok";
  process.env.STRIPE_PRICE_MANAGED = "price_managed";
});
afterEach(() => {
  for (const k of [
    "VITE_SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_PRICE_BYOK",
    "STRIPE_PRICE_MANAGED",
  ]) {
    delete process.env[k];
  }
});

const paidPass = (languages: string, id = "cs_1") => ({
  id: "evt_1",
  type: "checkout.session.completed",
  data: {
    object: {
      id,
      mode: "payment",
      payment_status: "paid",
      customer: "cus_1",
      metadata: { org: ORG, product: "pass", languages },
    },
  },
});

describe("POST /api/stripe-webhook", () => {
  it("believes nothing without Stripe's signature, a fresh one, made with our secret", async () => {
    const { rpcs } = world();
    expect((await deliver(paidPass("2"), { header: "t=1,v1=00" })).status).toBe(400);
    expect((await deliver(paidPass("2"), { t: Math.floor(Date.now() / 1000) - 600 })).status).toBe(400);
    const payload = JSON.stringify(paidPass("2"));
    const forged = await POST(
      new Request("https://example.com/api/stripe-webhook", {
        method: "POST",
        headers: { "stripe-signature": await sign(payload, undefined, "whsec_someone_else") },
        body: payload,
      }),
    );
    expect(forged.status).toBe(400);
    expect(rpcs).toHaveLength(0);
  });

  it("gives an Event Pass its hours per language and thirty days of rooms, keyed to the session", async () => {
    const { rpcs } = world();
    expect((await deliver(paidPass("3"))).status).toBe(200);
    expect(rpcs.map((r) => r.fn)).toEqual(["billing_link_customer", "billing_grant"]);
    expect(rpcs[1]!.args).toEqual({
      grant_key: "checkout:cs_1",
      church: ORG,
      seconds: 3 * 8 * 3600,
      pass_days: 30,
    });
  });

  it("gives nothing for a checkout that is not paid yet", async () => {
    const { rpcs } = world();
    const event = paidPass("2");
    (event.data.object as Record<string, unknown>)["payment_status"] = "unpaid";
    await deliver(event);
    expect(rpcs.map((r) => r.fn)).toEqual(["billing_link_customer"]);
  });

  it("records a subscription as Stripe reports it now, not as the event said", async () => {
    const { rpcs, stripeCalls } = world({ status: "past_due" });
    await deliver({
      id: "evt_2",
      type: "customer.subscription.updated",
      data: { object: { id: "sub_1", status: "active" } },
    });
    expect(stripeCalls[0]).toBe("https://api.stripe.com/v1/subscriptions/sub_1");
    const sync = rpcs.find((r) => r.fn === "billing_sync_subscription")!;
    const { read_at, ...rest } = sync.args;
    expect(rest).toEqual({
      church: ORG,
      subscription: "sub_1",
      new_plan: "managed",
      status: "past_due",
      period_end: new Date(1_900_000_000 * 1000).toISOString(),
      cancel_at_period_end: false,
      customer: "cus_1",
    });
    // The moment the data was current, so an older read cannot overwrite it.
    expect(Date.now() - Date.parse(String(read_at))).toBeLessThan(5000);
  });

  // Two deliveries handled at once: the database keeps the newer read, and
  // the older one is not mistaken for a second subscription.
  it("neither cancels nor withholds hours from a subscription whose read was stale", async () => {
    const { rpcs, stripeWrites } = world({}, { sync: "stale" });
    await deliver({
      id: "e",
      type: "invoice.paid",
      data: { object: { id: "in_5", billing_reason: "subscription_cycle", subscription: "sub_1" } },
    });
    expect(stripeWrites).toHaveLength(0);
    expect(rpcs.find((r) => r.fn === "billing_grant")!.args["grant_key"]).toBe("invoice:in_5");
  });

  // Comp is the owner's word; the webhook neither overwrites it nor cancels
  // what the organization still pays for. The owner does that in Stripe.
  it("leaves a comp organization's subscription alone", async () => {
    const { stripeWrites } = world({}, { sync: "comp" });
    await deliver({ id: "e", type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });
    expect(stripeWrites).toHaveLength(0);
  });

  // A plan switched by hand changes the price, not the product written at
  // checkout; brought up to date so a later price change cannot misread it.
  it("updates the recorded product after a switch by price", async () => {
    const { stripeWrites } = world({ metadata: { org: ORG, product: "byok" } });
    await deliver({ id: "e", type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });
    expect(stripeWrites).toEqual([
      { method: "POST", url: "https://api.stripe.com/v1/subscriptions/sub_1", body: "metadata%5Bproduct%5D=managed" },
    ]);
  });

  it("ignores a subscription for a price that is none of our plans", async () => {
    const { rpcs } = world({ metadata: { org: ORG }, items: { data: [{ price: { id: "price_other" } }] } });
    await deliver({ id: "e", type: "customer.subscription.created", data: { object: { id: "sub_1" } } });
    expect(rpcs).toHaveLength(0);
  });

  // A price replaced in Vercel must not orphan the subscribers still on it:
  // their cancellations and renewals keep arriving.
  it("knows an old price's subscribers by the product written at checkout", async () => {
    const { rpcs } = world({ metadata: { org: ORG, product: "managed" }, items: { data: [{ price: { id: "price_old" } }] } });
    await deliver({ id: "e", type: "customer.subscription.deleted", data: { object: { id: "sub_1" } } });
    expect(rpcs.find((r) => r.fn === "billing_sync_subscription")!.args["new_plan"]).toBe("managed");
  });

  // Two checkout tabs make two subscriptions; the one not on file is cancelled
  // so nobody pays twice, and it grants nothing.
  it("cancels a second live subscription, and gives its invoice no hours", async () => {
    const { rpcs, stripeWrites } = world({}, { sync: "other" });
    await deliver({
      id: "e",
      type: "invoice.paid",
      data: { object: { id: "in_9", billing_reason: "subscription_create", subscription: "sub_1" } },
    });
    expect(stripeWrites).toEqual([{ method: "DELETE", url: "https://api.stripe.com/v1/subscriptions/sub_1" }]);
    expect(rpcs.some((r) => r.fn === "billing_grant")).toBe(false);
    // An old one that is already over is simply not on file: nothing to cancel.
    const old = world({ status: "canceled" }, { sync: "other" });
    await deliver({ id: "e", type: "customer.subscription.deleted", data: { object: { id: "sub_1" } } });
    expect(old.stripeWrites).toHaveLength(0);
  });

  it("takes back a one-off purchase refunded in full or disputed, and not a partial refund", async () => {
    let w = world({}, { sessions: [{ id: "cs_1", metadata: { org: ORG } }] });
    await deliver({ id: "e", type: "charge.refunded", data: { object: { refunded: true, payment_intent: "pi_1" } } });
    expect(w.rpcs).toEqual([{ fn: "billing_revoke", args: { grant_key: "checkout:cs_1", church: ORG } }]);
    w = world({}, { sessions: [{ id: "cs_1", metadata: { org: ORG } }] });
    await deliver({ id: "e", type: "charge.dispute.created", data: { object: { payment_intent: "pi_1" } } });
    expect(w.rpcs.map((r) => r.fn)).toEqual(["billing_revoke"]);
    w = world({}, { sessions: [{ id: "cs_1", metadata: { org: ORG } }] });
    await deliver({ id: "e", type: "charge.refunded", data: { object: { refunded: false, payment_intent: "pi_1" } } });
    expect(w.rpcs).toHaveLength(0);
  });

  // A 100% promotion code the owner handed out is still a purchase.
  it("grants a checkout that needed no payment", async () => {
    const { rpcs } = world();
    const event = paidPass("2");
    (event.data.object as Record<string, unknown>)["payment_status"] = "no_payment_required";
    await deliver(event);
    expect(rpcs.map((r) => r.fn)).toContain("billing_grant");
  });

  it("adds Managed hours on a new subscription and on each renewal, once per invoice", async () => {
    for (const billing_reason of ["subscription_create", "subscription_cycle"]) {
      const { rpcs } = world();
      await deliver({
        id: "evt_3",
        type: "invoice.paid",
        data: { object: { id: "in_1", billing_reason, parent: { subscription_details: { subscription: "sub_1" } } } },
      });
      const grant = rpcs.find((r) => r.fn === "billing_grant")!;
      expect(grant.args).toEqual({ grant_key: "invoice:in_1", church: ORG, seconds: 50 * 3600, pass_days: 0 });
    }
  });

  // Switching plan mid-period must not be a way to collect a month twice.
  it("gives no hours for a mid-period change, or for a Self-serve invoice", async () => {
    let { rpcs } = world();
    await deliver({
      id: "e",
      type: "invoice.paid",
      data: { object: { id: "in_2", billing_reason: "subscription_update", subscription: "sub_1" } },
    });
    expect(rpcs.some((r) => r.fn === "billing_grant")).toBe(false);
    ({ rpcs } = world({ items: { data: [{ price: { id: "price_byok" } }] } }));
    await deliver({
      id: "e",
      type: "invoice.paid",
      data: { object: { id: "in_3", billing_reason: "subscription_cycle", subscription: "sub_1" } },
    });
    expect(rpcs.some((r) => r.fn === "billing_grant")).toBe(false);
    expect(rpcs.find((r) => r.fn === "billing_sync_subscription")!.args["new_plan"]).toBe("byok");
  });

  // A failure on our side must make Stripe try again; the grant keys make the
  // retry safe.
  it("answers 500 when the database will not take it, so Stripe retries", async () => {
    world({}, { rpcFails: true });
    expect((await deliver(paidPass("2"))).status).toBe(500);
  });

  it("acknowledges an event it does not act on", async () => {
    const { rpcs } = world();
    expect((await deliver({ id: "e", type: "customer.created", data: { object: {} } })).status).toBe(200);
    expect(rpcs).toHaveLength(0);
  });

  it("is a setup problem when the deployment has no Stripe secret", async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    expect((await deliver(paidPass("2"))).status).toBe(501);
  });
});
