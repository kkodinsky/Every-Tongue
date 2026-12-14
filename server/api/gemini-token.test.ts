import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GEMINI_LIVE_MODELS, GEMINI_LIVE_MODEL_DEFAULT as WEB_DEFAULT } from "../web/src/lib/geminiModels";
import { GEMINI_LIVE_MODEL_DEFAULT, GEMINI_LIVE_MODEL_IDS, POST } from "./gemini-token";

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
function world(
  opts: { trialGranted?: boolean; balance?: number; member?: boolean; mint?: boolean | "throw"; schema?: boolean } = {},
) {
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
        // A database without the migration: PostgREST rejects the column.
        if (opts.schema === false) return new Response("{}", { status: 400 });
        return new Response(
          JSON.stringify(
            opts.member === false
              ? []
              : [{ church_id: CHURCH, churches: { trial_granted: state.trialGranted, translation_seconds: state.balance } }],
          ),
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
        if (fn === "grant_translation_trial") {
          if (state.trialGranted) return new Response("false");
          state.trialGranted = true;
          state.balance += args["seconds"]!;
          return new Response("true");
        }
        return new Response("null");
      }
      if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/auth_tokens")) {
        state.mints.push(JSON.parse(String(init?.body)));
        if (opts.mint === "throw") throw new Error("timeout");
        return opts.mint === false
          ? new Response("no", { status: 500 })
          : new Response(JSON.stringify({ name: "auth_tokens/abc123" }));
      }
      // The store.
      const [cmd, key, value] = JSON.parse(String(init?.body)) as [string, string, string];
      if (cmd === "INCR") state.store.set(key, Number(state.store.get(key) ?? 0) + 1);
      if (cmd === "DECR") state.store.set(key, Number(state.store.get(key) ?? 0) - 1);
      if (cmd === "SET") state.store.set(key, value);
      const result =
        cmd === "INCR" || cmd === "DECR" || cmd === "GET" ? (state.store.get(key) ?? null) : cmd === "GETDEL" ? (() => { const v = state.store.get(key) ?? null; state.store.delete(key); return v; })() : "OK";
      return new Response(JSON.stringify({ result }));
    }),
  );
  return state;
}

beforeEach(() => {
  // These tests are the billing-on world; billing is off by default.
  process.env.VITE_BILLING_ENABLED = "true";
  process.env.VITE_SUPABASE_URL = "https://sb.example.com";
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "anon";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service";
  process.env.GEMINI_API_KEY = "AIzaOwner";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.com";
  process.env.UPSTASH_REDIS_REST_TOKEN = "t";
});
afterEach(() => {
  delete process.env.VITE_BILLING_ENABLED;
  for (const k of ["VITE_SUPABASE_URL", "VITE_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SERVICE_ROLE_KEY", "GEMINI_API_KEY", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "GEMINI_LIVE_MODEL"]) {
    delete process.env[k];
  }
  vi.useRealTimers();
});

describe("POST /api/gemini-token", () => {
  it("grants the trial on first use, takes a slice, and mints a token that ends with it", async () => {
    const state = world({ trialGranted: false, balance: 0 });
    const res = await post({ action: "issue", auth: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; seconds: number; remaining: number };
    expect(body.token).toBe("auth_tokens/abc123");
    expect(body.seconds).toBe(10 * 60);
    expect(body.remaining).toBe(20 * 60);
    expect(state.balance).toBe(20 * 60);
    const mint = state.mints[0]!;
    expect(mint["uses"]).toBe(1);
    const window = (Date.parse(String(mint["expireTime"])) - Date.now()) / 1000;
    expect(window).toBeGreaterThan(10 * 60 - 5);
    expect(window).toBeLessThanOrEqual(10 * 60);
    expect(mint["liveConnectConstraints"]).toEqual({ model: "models/gemini-4-live-translate" });
    expect(state.rpcs.every((r) => r.key === "service")).toBe(true);
    // One trial granted, one counted.
    expect(state.store.get(`gt:trials:${new Date().toISOString().slice(0, 10)}`)).toBe(1);
  });

  // A new-style secret key is not a JWT: apikey only, never as a Bearer token.
  // A legacy service_role JWT goes in both.
  it("sends a secret key as apikey only, and a legacy JWT as both", async () => {
    for (const [key, bearer] of [["sb_secret_abc", null], ["eyJlegacy", "Bearer eyJlegacy"]] as const) {
      process.env.SUPABASE_SERVICE_ROLE_KEY = key;
      const seen: (string | null)[] = [];
      world({ balance: 3600 });
      const inner = globalThis.fetch;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (url.includes("/rpc/")) seen.push(new Headers(init?.headers).get("Authorization"));
        return inner(url, init);
      });
      await post({ action: "issue", auth: AUTH });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((h) => h === bearer)).toBe(true);
    }
  });

  // The refund that used to follow a session let a modified console release at
  // once and keep using a token Google cannot revoke. There is no release now.
  it("has no way to give time back", async () => {
    world({ balance: 3600 });
    expect((await post({ action: "release", id: "0".repeat(32) })).status).toBe(400);
  });

  it("grants the trial once, and gives only what is left", async () => {
    const state = world({ trialGranted: true, balance: 120 });
    const body = (await (await post({ action: "issue", auth: AUTH })).json()) as { seconds: number; remaining: number };
    expect(body.seconds).toBe(120);
    expect(body.remaining).toBe(0);
    expect(state.rpcs.map((r) => r.fn)).not.toContain("grant_translation_trial");
    const out = await post({ action: "issue", auth: AUTH });
    expect(out.status).toBe(402);
    expect(await out.json()).toEqual({ error: "no_time" });
  });

  // Counted only when granted: repeated or refused requests from one new
  // organization cannot use up everyone else's trials.
  it("counts a trial only when it is actually granted", async () => {
    const state = world({ trialGranted: false, balance: 0 });
    await post({ action: "issue", auth: AUTH });
    await post({ action: "issue", auth: AUTH });
    expect(state.store.get(`gt:trials:${new Date().toISOString().slice(0, 10)}`)).toBe(1);
  });

  it("tells a new organization the day's trials are taken, rather than that it used time up", async () => {
    const state = world({ trialGranted: false, balance: 0 });
    state.store.set(`gt:trials:${new Date().toISOString().slice(0, 10)}`, 50);
    const res = await post({ action: "issue", auth: AUTH });
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "trials_full" });
    expect(state.rpcs.map((r) => r.fn)).not.toContain("grant_translation_trial");
  });

  // The place is taken before the grant, so simultaneous first requests
  // cannot all read "room left" and all be granted; a refused one hands its
  // place back, so the count stays at what was really given.
  it("does not let a refused request keep a place in the day's trials", async () => {
    const state = world({ trialGranted: false, balance: 0 });
    const day = `gt:trials:${new Date().toISOString().slice(0, 10)}`;
    state.store.set(day, 50);
    await post({ action: "issue", auth: AUTH });
    expect(state.store.get(day)).toBe(50);
  });

  // The race itself: three first requests land together with one place left.
  // Reading the count and adding to it afterwards let all three through to
  // the grant; taking a place first lets exactly one.
  it("lets one of several simultaneous requests through to the last place", async () => {
    const state = world({ trialGranted: false, balance: 0 });
    const day = `gt:trials:${new Date().toISOString().slice(0, 10)}`;
    state.store.set(day, 49);
    await Promise.all([1, 2, 3].map(() => post({ action: "issue", auth: AUTH })));
    expect(state.rpcs.filter((r) => r.fn === "grant_translation_trial")).toHaveLength(1);
    expect(state.store.get(day)).toBe(50);
  });

  it("grants the last trial of the day and no more", async () => {
    const state = world({ trialGranted: false, balance: 0 });
    const day = `gt:trials:${new Date().toISOString().slice(0, 10)}`;
    state.store.set(day, 49);
    const res = await post({ action: "issue", auth: AUTH });
    expect(res.status).toBe(200);
    expect(state.store.get(day)).toBe(50);
  });

  it("tells an address that asks too often to wait", async () => {
    const state = world({ trialGranted: true, balance: 3600 });
    const window = Math.floor(Date.now() / 60_000);
    state.store.set(`gt:rl:203.0.113.9:${window}`, 120);
    const res = await POST(
      new Request("https://x/api/gemini-token", {
        method: "POST",
        headers: { "x-forwarded-for": "203.0.113.9" },
        body: JSON.stringify({ action: "issue", auth: AUTH }),
      }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(state.rpcs).toHaveLength(0);
  });

  it("gives nothing to a caller who is not signed in to an organization", async () => {
    const state = world({ balance: 3600 });
    expect((await post({ action: "issue", auth: "a-forged-token-that-is-long-enough" })).status).toBe(401);
    expect((await post({ action: "issue" })).status).toBe(401);
    world({ balance: 3600, member: false });
    expect((await post({ action: "issue", auth: AUTH })).status).toBe(401);
    expect(state.mints).toHaveLength(0);
  });

  // Our failure after the slice was taken: the slice goes back, or every retry
  // through an outage would pay again.
  it("returns the slice when Gemini will not mint, or does not answer", async () => {
    for (const mint of [false, "throw"] as const) {
      const state = world({ balance: 3600, mint });
      expect((await post({ action: "issue", auth: AUTH })).status).toBe(502);
      expect(state.balance).toBe(3600);
    }
  });

  it("refuses a new trial when TRIALS_ENABLED is false, and still mints paid time", async () => {
    process.env.TRIALS_ENABLED = "false";
    try {
      const none = world({ trialGranted: false, balance: 0 });
      const refused = await post({ action: "issue", auth: AUTH });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual({ error: "trials_disabled" });
      expect(none.rpcs).toHaveLength(0);
      expect(none.mints).toHaveLength(0);
      expect(none.store.size).toBe(0);

      const paid = world({ trialGranted: false, balance: 3600 });
      const res = await post({ action: "issue", auth: AUTH });
      expect(res.status).toBe(200);
      expect(paid.rpcs.map((r) => r.fn)).toEqual(["debit_translation"]);
      expect(paid.mints).toHaveLength(1);

      const already = world({ trialGranted: true, balance: 3600 });
      expect((await post({ action: "issue", auth: AUTH })).status).toBe(200);
      expect(already.rpcs.map((r) => r.fn)).not.toContain("grant_translation_trial");
    } finally {
      delete process.env.TRIALS_ENABLED;
    }
  });

  it("honors TRIALS_PER_DAY and ignores a value that is not a positive integer", async () => {
    const day = `gt:trials:${new Date().toISOString().slice(0, 10)}`;
    process.env.TRIALS_PER_DAY = "2";
    try {
      const low = world({ trialGranted: false, balance: 0 });
      low.store.set(day, 2);
      const res = await post({ action: "issue", auth: AUTH });
      expect(res.status).toBe(402);
      expect(await res.json()).toEqual({ error: "trials_full" });
    } finally {
      delete process.env.TRIALS_PER_DAY;
    }

    process.env.TRIALS_PER_DAY = "80";
    try {
      const high = world({ trialGranted: false, balance: 0 });
      high.store.set(day, 50);
      expect((await post({ action: "issue", auth: AUTH })).status).toBe(200);
      expect(high.rpcs.some((r) => r.fn === "grant_translation_trial")).toBe(true);
    } finally {
      delete process.env.TRIALS_PER_DAY;
    }

    process.env.TRIALS_PER_DAY = "nope";
    try {
      const fallback = world({ trialGranted: false, balance: 0 });
      fallback.store.set(day, 49);
      expect((await post({ action: "issue", auth: AUTH })).status).toBe(200);
    } finally {
      delete process.env.TRIALS_PER_DAY;
    }
  });

  it("honors GEMINI_TOKEN_RATE_LIMIT_MAX and ignores a value that is not a positive integer", async () => {
    const window = Math.floor(Date.now() / 60_000);
    const key = `gt:rl:203.0.113.9:${window}`;
    const ask = () =>
      POST(
        new Request("https://x/api/gemini-token", {
          method: "POST",
          headers: { "x-forwarded-for": "203.0.113.9" },
          body: JSON.stringify({ action: "issue", auth: AUTH }),
        }),
      );

    process.env.GEMINI_TOKEN_RATE_LIMIT_MAX = "3";
    try {
      const low = world({ trialGranted: true, balance: 3600 });
      low.store.set(key, 3);
      expect((await ask()).status).toBe(429);
      expect(low.rpcs).toHaveLength(0);
    } finally {
      delete process.env.GEMINI_TOKEN_RATE_LIMIT_MAX;
    }

    process.env.GEMINI_TOKEN_RATE_LIMIT_MAX = "200";
    try {
      const high = world({ trialGranted: true, balance: 3600 });
      high.store.set(key, 120);
      expect((await ask()).status).toBe(200);
    } finally {
      delete process.env.GEMINI_TOKEN_RATE_LIMIT_MAX;
    }

    process.env.GEMINI_TOKEN_RATE_LIMIT_MAX = "nope";
    try {
      const fallback = world({ trialGranted: true, balance: 3600 });
      fallback.store.set(key, 50);
      expect((await ask()).status).toBe(200);
    } finally {
      delete process.env.GEMINI_TOKEN_RATE_LIMIT_MAX;
    }
  });

  it("grants no trial with billing off (the default), and still spends time already granted", async () => {
    delete process.env.VITE_BILLING_ENABLED;
    const none = world({ trialGranted: false, balance: 0 });
    const refused = await post({ action: "issue", auth: AUTH });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "trials_disabled" });
    expect(none.rpcs).toHaveLength(0);
    expect(none.mints).toHaveLength(0);

    const granted = world({ trialGranted: false, balance: 3600 });
    expect((await post({ action: "issue", auth: AUTH })).status).toBe(200);
    expect(granted.rpcs.map((r) => r.fn)).toEqual(["debit_translation"]);
  });

  it("locks the token to an allowlisted model the console names", async () => {
    const state = world({ balance: 3600 });
    const res = await post({ action: "issue", auth: AUTH, model: "models/gemini-4-live-translate" });
    expect(res.status).toBe(200);
    expect(state.mints[0]?.["liveConnectConstraints"]).toEqual({ model: "models/gemini-4-live-translate" });
  });

  it("accepts the bare model id and still locks the resource name", async () => {
    const state = world({ balance: 3600 });
    await post({ action: "issue", auth: AUTH, model: "gemini-4-live-translate" });
    expect(state.mints[0]?.["liveConnectConstraints"]).toEqual({ model: "models/gemini-4-live-translate" });
  });

  it("falls back when the requested model is not on the allowlist", async () => {
    const state = world({ balance: 3600 });
    const res = await post({
      action: "issue",
      auth: AUTH,
      model: "models/gemini-3.5-live-translate-preview/../../evil",
    });
    expect(res.status).toBe(200);
    expect(state.mints[0]?.["liveConnectConstraints"]).toEqual({
      model: "models/gemini-4-live-translate",
    });
    expect(JSON.stringify(state.mints[0])).not.toContain("evil");
  });

  it("uses GEMINI_LIVE_MODEL when the request names nothing, and ignores an invalid override", async () => {
    process.env.GEMINI_LIVE_MODEL = "models/gemini-3.5-live-translate-preview";
    const chosen = world({ balance: 3600 });
    await post({ action: "issue", auth: AUTH });
    expect(chosen.mints[0]?.["liveConnectConstraints"]).toEqual({
      model: "models/gemini-3.5-live-translate-preview",
    });

    process.env.GEMINI_LIVE_MODEL = "not-a-model";
    const ignored = world({ balance: 3600 });
    await post({ action: "issue", auth: AUTH });
    expect(ignored.mints[0]?.["liveConnectConstraints"]).toEqual({
      model: "models/gemini-4-live-translate",
    });
  });

  it("calls a missing setup a setup problem, not a retryable outage", async () => {
    world({ balance: 3600 });
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect((await post({ action: "issue", auth: AUTH })).status).toBe(501);
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service";
    delete process.env.UPSTASH_REDIS_REST_URL;
    expect((await post({ action: "issue", auth: AUTH })).status).toBe(501);
    process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.com";
    world({ balance: 3600, schema: false });
    expect((await post({ action: "issue", auth: AUTH })).status).toBe(501);
  });
});

describe("deployable as an unbundled function", () => {
  it("keeps its model allowlist in step with web/src/lib/geminiModels.ts", () => {
    expect([...GEMINI_LIVE_MODEL_IDS]).toEqual(GEMINI_LIVE_MODELS.map((model) => model.id));
    expect(GEMINI_LIVE_MODEL_DEFAULT).toBe(WEB_DEFAULT);
  });

  it("has no relative imports in any api/ function (Vercel cannot resolve them at run time)", () => {
    const dir = join(import.meta.dirname, ".");
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(join(dir, file), "utf8");
      expect(source, file).not.toMatch(/\bfrom\s+["']\.\.?\//);
      expect(source, file).not.toMatch(/\bimport\s*\(\s*["']\.\.?\//);
      // api/signal.test.ts references vite/client types for its web imports,
      // which makes import.meta.env type-check here too. It is undefined in a
      // deployed function, so refuse it by source instead.
      expect(source, file).not.toMatch(/import\.meta\.env/);
    }
  });
});
