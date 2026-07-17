import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./client-secret";

const okUpstream = () =>
  new Response(
    JSON.stringify({ value: "ek_test_123", expires_at: 1752700000, session: {} }),
    { status: 200 },
  );

const request = (auth?: string) =>
  new Request("https://example.com/api/client-secret", {
    method: "POST",
    headers: auth ? { authorization: auth } : {},
  });

beforeEach(() => {
  process.env.APP_BEARER_TOKEN = "test-app-token";
  process.env.OPENAI_API_KEY = "sk-test-secret";
  vi.stubGlobal("fetch", vi.fn(async () => okUpstream()));
});

describe("POST /api/client-secret", () => {
  it("rejects a missing bearer token", async () => {
    expect((await POST(request())).status).toBe(401);
  });

  it("rejects a wrong bearer token", async () => {
    expect((await POST(request("Bearer nope"))).status).toBe(401);
  });

  it("rejects everything when APP_BEARER_TOKEN is unset", async () => {
    delete process.env.APP_BEARER_TOKEN;
    expect((await POST(request("Bearer undefined"))).status).toBe(401);
  });

  it("returns the ephemeral secret on success", async () => {
    const res = await POST(request("Bearer test-app-token"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      clientSecret: "ek_test_123",
      expiresAt: 1752700000,
    });
  });

  it("sends the API key and translation session config upstream", async () => {
    await POST(request("Bearer test-app-token"));
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/realtime/translations/client_secrets");
    expect(init.headers.Authorization).toBe("Bearer sk-test-secret");
    const body = JSON.parse(init.body);
    expect(body.session.model).toBe("gpt-realtime-translate");
    expect(body.session.audio.output.language).toBe("en");
  });

  it("maps upstream failure to 502 with a non-sensitive body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom sk-real-key", { status: 500 })),
    );
    const res = await POST(request("Bearer test-app-token"));
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("sk-real-key");
  });

  it("never includes the OpenAI API key in any response", async () => {
    for (const req of [request(), request("Bearer nope"), request("Bearer test-app-token")]) {
      const text = await (await POST(req)).text();
      expect(text).not.toContain("sk-test-secret");
    }
  });

  it("returns 502 when upstream returns 200 with non-JSON body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json", { status: 200 })),
    );
    const res = await POST(request("Bearer test-app-token"));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "upstream_error" });
  });

  it("returns 502 when upstream returns 200 with missing value or expires_at", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
    );
    const res = await POST(request("Bearer test-app-token"));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "upstream_error" });
  });
});
