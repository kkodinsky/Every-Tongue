import { beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeBuiltinKeys } from "./churchAuth";

const request = (auth?: string) =>
  new Request("https://example.com/api/client-secret", {
    method: "POST",
    headers: auth ? { authorization: auth } : {},
  });

/// A Supabase membership reply. `null` church stands for an account that
/// belongs to none.
const supabaseReply = (church: { id: string; name: string; builtin: boolean } | null) =>
  new Response(
    JSON.stringify(
      church === null
        ? []
        : [{ churches: { id: church.id, name: church.name, uses_builtin_keys: church.builtin } }],
    ),
    { status: 200 },
  );

beforeEach(() => {
  process.env.APP_BEARER_TOKEN = "test-app-token";
  process.env.CONSOLE_PASSWORD = "test-console-pass";
  process.env.SUPABASE_URL = "https://project.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";
  delete process.env.VITE_SUPABASE_URL;
  delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
});

describe("legacy credentials", () => {
  // Checked first and without a round trip, so a console that has not signed
  // in yet behaves exactly as it did before accounts existed.
  it("accepts the app token and the console passphrase without asking Supabase", async () => {
    const fetchFn = vi.fn();
    for (const token of ["test-app-token", "test-console-pass"]) {
      const result = await authorizeBuiltinKeys(request(`Bearer ${token}`), fetchFn as never);
      expect(result).toEqual({ ok: true, caller: { kind: "legacy" } });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses a missing bearer without asking Supabase", async () => {
    const fetchFn = vi.fn();
    expect(await authorizeBuiltinKeys(request(), fetchFn as never)).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  // An unset variable must never authorize a blank `Bearer ` — the guard the
  // inlined version carried, kept.
  it("ignores empty credentials", async () => {
    delete process.env.APP_BEARER_TOKEN;
    delete process.env.CONSOLE_PASSWORD;
    delete process.env.SUPABASE_URL;
    const fetchFn = vi.fn();
    expect(await authorizeBuiltinKeys(request("Bearer "), fetchFn as never)).toMatchObject({
      ok: false,
      status: 401,
    });
  });
});

describe("church accounts", () => {
  it("passes an entitled church, and asks as the caller", async () => {
    const fetchFn = vi.fn(async () =>
      supabaseReply({ id: "c1", name: "Example Church Kogudus", builtin: true }),
    );
    const result = await authorizeBuiltinKeys(request("Bearer jwt-abc"), fetchFn as never);
    expect(result).toEqual({
      ok: true,
      caller: { kind: "church", churchId: "c1", churchName: "Example Church Kogudus" },
    });
    // Row-level security is what scopes the answer, so the caller's own token
    // must be the one presented — not the publishable key.
    const [, init] = fetchFn.mock.calls[0]!;
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer jwt-abc" });
  });

  // The ordinary case for every church but the deployment owner's, and not a
  // fault in their setup: the console turns this into "add your own API key".
  it("refuses a church without the entitlement", async () => {
    const fetchFn = vi.fn(async () => supabaseReply({ id: "c2", name: "Munich", builtin: false }));
    expect(await authorizeBuiltinKeys(request("Bearer jwt-abc"), fetchFn as never)).toEqual({
      ok: false,
      status: 403,
      error: "bring_your_own_key",
    });
  });

  // Distinct from a bad token: the fix is being added to a church, not signing
  // in again.
  it("separates an account with no church from a bad token", async () => {
    const noChurch = vi.fn(async () => supabaseReply(null));
    expect(await authorizeBuiltinKeys(request("Bearer jwt-abc"), noChurch as never)).toMatchObject({
      status: 403,
      error: "no_church",
    });

    const rejected = vi.fn(async () => new Response("{}", { status: 401 }));
    expect(await authorizeBuiltinKeys(request("Bearer bogus"), rejected as never)).toMatchObject({
      status: 401,
      error: "unauthorized",
    });
  });

  // A credential that is not legacy, on a deployment with no accounts, cannot
  // be anything — and must not become a 503 that looks like our outage.
  it("refuses an unknown credential when accounts are not configured", async () => {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_PUBLISHABLE_KEY;
    const fetchFn = vi.fn();
    expect(await authorizeBuiltinKeys(request("Bearer jwt-abc"), fetchFn as never)).toMatchObject({
      status: 401,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("when Supabase is unreachable", () => {
  // Our problem, not the caller's. Reporting it as 401 would send an operator
  // hunting for a credential that is perfectly fine, mid-service.
  it("reports 503 rather than a denial", async () => {
    const threw = vi.fn(async () => {
      throw new Error("network");
    });
    expect(await authorizeBuiltinKeys(request("Bearer jwt-abc"), threw as never)).toEqual({
      ok: false,
      status: 503,
      error: "auth_unavailable",
    });

    const broken = vi.fn(async () => new Response("nope", { status: 500 }));
    expect(await authorizeBuiltinKeys(request("Bearer jwt-abc"), broken as never)).toMatchObject({
      status: 503,
    });
  });
});
