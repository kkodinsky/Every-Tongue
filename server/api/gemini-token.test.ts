import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./gemini-token";

const okUpstream = () =>
  new Response(
    JSON.stringify({ name: "auth_tokens/test123", expireTime: "2026-08-01T12:30:00Z" }),
    { status: 200 },
  );

const request = (auth?: string) =>
  new Request("https://example.com/api/gemini-token", {
    method: "POST",
    headers: auth ? { authorization: auth } : {},
  });

beforeEach(() => {
  // Accounts are switched OFF for these cases on purpose. Vitest inherits
  // server/.env.local, which carries the Supabase variables on a developer's
  // machine and not in CI — so without this the same test exercises the church
  // path locally and the legacy path on a build server. The church path has
  // its own file (lib/churchAuth.test.ts).
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_PUBLISHABLE_KEY;
  delete process.env.VITE_SUPABASE_URL;
  delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  process.env.APP_BEARER_TOKEN = "test-app-token";
  process.env.CONSOLE_PASSWORD = "test-console-pass";
  process.env.GEMINI_API_KEY = "gk-test-secret";
  vi.stubGlobal("fetch", vi.fn(async () => okUpstream()));
});

describe("POST /api/gemini-token", () => {
  it("rejects a missing or wrong bearer token", async () => {
    expect((await POST(request())).status).toBe(401);
    expect((await POST(request("Bearer nope"))).status).toBe(401);
  });

  it("accepts both operator credentials", async () => {
    expect((await POST(request("Bearer test-app-token"))).status).toBe(200);
    expect((await POST(request("Bearer test-console-pass"))).status).toBe(200);
  });

  it("returns 501 not_configured when the server has no Gemini key", async () => {
    delete process.env.GEMINI_API_KEY;
    const res = await POST(request("Bearer test-app-token"));
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "not_configured" });
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  it("mints a single-use token and returns its name", async () => {
    const res = await POST(request("Bearer test-app-token"));
    expect(await res.json()).toEqual({
      token: "auth_tokens/test123",
      expiresAt: "2026-08-01T12:30:00Z",
    });
    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1alpha/auth_tokens");
    expect(init.headers["x-goog-api-key"]).toBe("gk-test-secret");
    expect(JSON.parse(init.body)).toEqual({ uses: 1 });
  });

  it("maps upstream failure to 502 and never leaks the key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 403 })));
    const res = await POST(request("Bearer test-app-token"));
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("gk-test-secret");
  });

  it("returns 502 on a 200 with no token name", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
    expect((await POST(request("Bearer test-app-token"))).status).toBe(502);
  });
});
