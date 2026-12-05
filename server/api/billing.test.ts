import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./billing";

const AUTH = "header.payload.signature-of-a-real-session";
const ORG = "c0ffee00-0000-4000-8000-000000000001";

const post = (body: unknown) =>
  POST(
    new Request("https://example.com/api/billing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

function world(church: Record<string, unknown> = {}) {
  const sessions: { path: string; params: URLSearchParams }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (url.startsWith("https://sb.example.com/rest/v1/memberships")) {
        if (headers.get("Authorization") !== `Bearer ${AUTH}`) return new Response("{}", { status: 401 });
        return new Response(JSON.stringify([{ church_id: ORG, churches: { name: "Org", ...church } }]));
      }
      if (url === "https://sb.example.com/auth/v1/user") {
        return new Response(JSON.stringify({ email: "ops@example.com" }));
      }
      if (url.startsWith("https://api.stripe.com/v1/")) {
        const path = url.slice("https://api.stripe.com/v1/".length);
        sessions.push({ path, params: new URLSearchParams(String(init?.body)) });
        return new Response(JSON.stringify({ url: `https://checkout.stripe.com/${path}` }));
      }
      return new Response("unexpected", { status: 500 });
    }),
  );
  return sessions;
}

beforeEach(() => {
  // These tests are the billing-on world; billing is off by default.
  process.env.VITE_BILLING_ENABLED = "true";
  process.env.VITE_SUPABASE_URL = "https://sb.example.com";
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "anon";
  process.env.STRIPE_SECRET_KEY = "sk_test_x";
  process.env.STRIPE_PRICE_BYOK = "price_byok";
  process.env.STRIPE_PRICE_MANAGED = "price_managed";
  process.env.STRIPE_PRICE_PASS = "price_pass";
  process.env.STRIPE_PRICE_PASS_LANGUAGE = "price_lang";
  process.env.STRIPE_PRICE_HOURS = "price_hours";
});
afterEach(() => {
  delete process.env.VITE_BILLING_ENABLED;
  for (const k of Object.keys(process.env)) if (k.startsWith("STRIPE_") || k.startsWith("VITE_SUPABASE")) delete process.env[k];
});

describe("POST /api/billing", () => {
  it("sells nothing with billing off (the default), whatever Stripe keys are set", async () => {
    delete process.env.VITE_BILLING_ENABLED;
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const res = await post({ action: "checkout", product: "byok", auth: "header.payload.sig" });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "not_configured" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("still opens the portal with billing off, for a subscription from before", async () => {
    delete process.env.VITE_BILLING_ENABLED;
    const sessions = world({ stripe_customer_id: "cus_1" });
    expect((await post({ action: "portal", auth: AUTH })).status).toBe(200);
    expect(sessions.map((x) => x.path)).toEqual(["billing_portal/sessions"]);
  });

  it("opens a subscription checkout labelled with the caller's organization", async () => {
    const sessions = world();
    const res = await post({ action: "checkout", product: "byok", auth: AUTH });
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.com/checkout/sessions" });
    const p = sessions[0]!.params;
    expect(p.get("mode")).toBe("subscription");
    expect(p.get("line_items[0][price]")).toBe("price_byok");
    expect(p.get("client_reference_id")).toBe(ORG);
    expect(p.get("subscription_data[metadata][org]")).toBe(ORG);
    expect(p.get("customer_email")).toBe("ops@example.com");
    expect(p.get("success_url")).toBe("https://example.com/console?billing=done");
  });

  it("prices extra Event Pass languages as their own line", async () => {
    const sessions = world({ stripe_customer_id: "cus_1" });
    await post({ action: "checkout", product: "pass", languages: 4, auth: AUTH });
    const p = sessions[0]!.params;
    expect(p.get("mode")).toBe("payment");
    expect(p.get("line_items[1][price]")).toBe("price_lang");
    expect(p.get("line_items[1][quantity]")).toBe("2");
    expect(p.get("metadata[languages]")).toBe("4");
    expect(p.get("customer")).toBe("cus_1");
    for (const languages of [1, 9, 2.5, "3"]) {
      expect((await post({ action: "checkout", product: "pass", languages, auth: AUTH })).status).toBe(400);
    }
  });

  it("will not start a second subscription beside a live one", async () => {
    world({ plan: "byok", plan_status: "active" });
    expect((await post({ action: "checkout", product: "managed", auth: AUTH })).status).toBe(409);
    // A one-off purchase is fine on any plan.
    expect((await post({ action: "checkout", product: "hours", auth: AUTH })).status).toBe(200);
  });

  it("lets a cancelled or unpaid organization subscribe again", async () => {
    for (const plan_status of ["canceled", "unpaid", "incomplete_expired"]) {
      world({ plan: "byok", plan_status });
      expect((await post({ action: "checkout", product: "byok", auth: AUTH })).status).toBe(200);
    }
  });

  it("keeps a comp organization's comp: no subscription over it", async () => {
    world({ plan: "comp", plan_status: "active" });
    expect((await post({ action: "checkout", product: "byok", auth: AUTH })).status).toBe(409);
    expect((await post({ action: "checkout", product: "pass", auth: AUTH })).status).toBe(200);
  });

  it("lets a checkout page live only as long as Stripe allows at least", async () => {
    const sessions = world();
    await post({ action: "checkout", product: "byok", auth: AUTH });
    const expires = Number(sessions[0]!.params.get("expires_at"));
    expect(expires - Date.now() / 1000).toBeGreaterThan(30 * 60);
    expect(expires - Date.now() / 1000).toBeLessThan(32 * 60);
  });

  it("opens the portal only for an organization Stripe knows", async () => {
    world();
    expect((await post({ action: "portal", auth: AUTH })).status).toBe(404);
    const sessions = world({ stripe_customer_id: "cus_1" });
    expect((await post({ action: "portal", auth: AUTH })).status).toBe(200);
    expect(sessions[0]!.path).toBe("billing_portal/sessions");
    expect(sessions[0]!.params.get("customer")).toBe("cus_1");
  });

  it("asks who is paying before anything else", async () => {
    const sessions = world();
    expect((await post({ action: "checkout", product: "byok", auth: "forged-token-long-enough-x" })).status).toBe(401);
    expect((await post({ action: "checkout", product: "byok" })).status).toBe(401);
    expect((await post({ action: "checkout", product: "gold", auth: AUTH })).status).toBe(400);
    expect(sessions).toHaveLength(0);
  });

  it("is a setup problem without Stripe configured", async () => {
    world();
    delete process.env.STRIPE_PRICE_MANAGED;
    expect((await post({ action: "checkout", product: "managed", auth: AUTH })).status).toBe(501);
    delete process.env.STRIPE_SECRET_KEY;
    expect((await post({ action: "portal", auth: AUTH })).status).toBe(501);
  });
});
