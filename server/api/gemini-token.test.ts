import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./gemini-token";

const post = (body: unknown) =>
  POST(
    new Request("https://example.com/api/gemini-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const AUTH = "header.payload.signature-of-a-real-session";
const CHURCH = "c0ffee00-0000-4000-8000-000000000001";

/// Supabase (PostgREST + RPC), Gemini's token endpoint, and the store, routed
/// by URL. `balance` and `trialGranted` model the organization's row.
function world(opts: { trialGranted?: boolean; balance?: number; member?: boolean; mint?: boolean } = {}) {
  const state = {
    balance: opts.balance ?? 0,
    trialGranted: opts.trialGranted ?? true,
    store: new Map<string, string | number>(),
    rpcs: [] as { fn: string; args: Record<string, unknown>; key: string | null }[],
    mints: [] as Record<string, unknown>[],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (url.startsWith("https://sb.example.com/rest/v1/memberships")) {
        if (headers.get("Authorization") !== `Bearer ${AUTH}`) return new Response("{}", { status: 401 });
        return new Response(
          JSON.stringify(opts.member === false ? [] : [{ church_id: CHURCH, churches: { trial_granted: state.trialGranted } }]),
        );
      }
      if (url.startsWith("https://sb.example.com/rest/v1/rpc/")) {
        const fn = url.split("/").pop()!;
        const args = JSON.parse(String(init?.body)) as Record<string, number>;
        state.rpcs.push({ fn, args, key: headers.get("apikey") });
        if (fn === "debit_translation") {
          const granted = Math.min(args["wanted"]!, state.balance);
          state.balance -= granted;
          return new Response(JSON.stringify(granted));
        }
        if (fn === "credit_translation") state.balance += args["seconds"]!;
        if (fn === "grant_translation_trial" && !state.trialGranted) {
          state.trialGranted = true;
          state.balance += args["seconds"]!;
        }
        return new Response("null");
      }
      if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/auth_tokens")) {
        state.mints.push(JSON.parse(String(init?.body)));
        return opts.mint === false
          ? new Response("no", { status: 500 })
          : new Response(JSON.stringify({ name: "auth_tokens/abc123" }));
      }
      // The store.
      const [cmd, key, value] = JSON.parse(String(init?.body)) as [string, string, string];
      if (cmd === "INCR") state.store.set(key, Number(state.store.get(key) ?? 0) + 1);
      if (cmd === "SET") state.store.set(key, value);
      const result =
        cmd === "INCR" ? state.store.get(key) : cmd === "GETDEL" ? (() => { const v = state.store.get(key) ?? null; state.store.delete(key); return v; })() : "OK";
      return new Response(JSON.stringify({ result }));
    }),
  );
  return state;
}

beforeEach(() => {
  process.env.VITE_SUPABASE_URL = "https://sb.example.com";
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "anon";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service";
  process.env.GEMINI_API_KEY = "AIzaOwner";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.com";
  process.env.UPSTASH_REDIS_REST_TOKEN = "t";
});
afterEach(() => {
  for (const k of ["VITE_SUPABASE_URL", "VITE_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SERVICE_ROLE_KEY", "GEMINI_API_KEY", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"]) {
    delete process.env[k];
  }
  vi.useRealTimers();
});

describe("POST /api/gemini-token", () => {
  it("grants the trial on first use, takes a slice, and mints a token that ends with it", async () => {
    const state = world({ trialGranted: false, balance: 0 });
    const res = await post({ action: "issue", auth: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; id: string; seconds: number };
    expect(body.token).toBe("auth_tokens/abc123");
    expect(body.seconds).toBe(15 * 60);
    expect(body.id).toMatch(/^[0-9a-f]{32}$/);
    // 30 trial minutes in, 15 taken for this session.
    expect(state.balance).toBe(15 * 60);
    const mint = state.mints[0]!;
    expect(mint["uses"]).toBe(1);
    const window = (Date.parse(String(mint["expireTime"])) - Date.now()) / 1000;
    expect(window).toBeGreaterThan(15 * 60 - 5);
    expect(window).toBeLessThanOrEqual(15 * 60);
    expect(mint["liveConnectConstraints"]).toEqual({ model: "models/gemini-3.5-live-translate-preview" });
    // Balance writes only ever as the service role.
    expect(state.rpcs.every((r) => r.key === "service")).toBe(true);
  });

  it("grants the trial once, and gives only what is left", async () => {
    const state = world({ trialGranted: true, balance: 120 });
    const body = (await (await post({ action: "issue", auth: AUTH })).json()) as { seconds: number };
    expect(body.seconds).toBe(120);
    expect(state.rpcs.map((r) => r.fn)).not.toContain("grant_translation_trial");
    expect((await post({ action: "issue", auth: AUTH })).status).toBe(402);
  });

  it("stops granting new trials past the daily ceiling", async () => {
    const state = world({ trialGranted: false, balance: 0 });
    state.store.set(`gt:trials:${new Date().toISOString().slice(0, 10)}`, 50);
    expect((await post({ action: "issue", auth: AUTH })).status).toBe(402);
    expect(state.rpcs.map((r) => r.fn)).not.toContain("grant_translation_trial");
  });

  it("gives nothing to a caller who is not signed in to an organization", async () => {
    const state = world({ balance: 3600 });
    expect((await post({ action: "issue", auth: "a-forged-token-that-is-long-enough" })).status).toBe(401);
    expect((await post({ action: "issue" })).status).toBe(401);
    world({ balance: 3600, member: false });
    expect((await post({ action: "issue", auth: AUTH })).status).toBe(401);
    expect(state.mints).toHaveLength(0);
  });

  it("returns the slice if Gemini will not mint", async () => {
    const state = world({ balance: 3600, mint: false });
    expect((await post({ action: "issue", auth: AUTH })).status).toBe(502);
    expect(state.balance).toBe(3600);
  });

  it("gives back the unused part of a slice once, measured on its own clock", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-08T12:00:00Z") });
    const state = world({ balance: 3600 });
    const { id } = (await (await post({ action: "issue", auth: AUTH })).json()) as { id: string };
    expect(state.balance).toBe(3600 - 900);
    vi.setSystemTime(new Date("2026-11-08T12:04:00Z")); // 240 s used
    const first = (await (await post({ action: "release", id })).json()) as { returned: number };
    expect(first.returned).toBe(900 - 240);
    expect(state.balance).toBe(3600 - 240);
    // Released twice: nothing more comes back.
    expect(((await (await post({ action: "release", id })).json()) as { returned: number }).returned).toBe(0);
    expect(state.balance).toBe(3600 - 240);
  });

  it("refuses to run without its configuration", async () => {
    world({ balance: 3600 });
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect((await post({ action: "issue", auth: AUTH })).status).toBe(501);
  });
});
