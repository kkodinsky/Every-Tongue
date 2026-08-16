import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./client-secret";

const okUpstream = () =>
  new Response(
    JSON.stringify({ value: "ek_test_123", expires_at: 1752700000, session: {} }),
    { status: 200 },
  );

const request = (auth?: string, body?: unknown) =>
  new Request("https://example.com/api/client-secret", {
    method: "POST",
    headers: {
      ...(auth ? { authorization: auth } : {}),
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const sentBody = () => {
  const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
  return JSON.parse(fetchMock.mock.calls[0][1].body);
};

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

  it("rejects everything when no credentials are configured", async () => {
    delete process.env.APP_BEARER_TOKEN;
    delete process.env.CONSOLE_PASSWORD;
    expect((await POST(request("Bearer undefined"))).status).toBe(401);
    expect((await POST(request("Bearer "))).status).toBe(401);
  });

  it("accepts the iOS app bearer token", async () => {
    expect((await POST(request("Bearer test-app-token"))).status).toBe(200);
  });

  it("accepts the web-console passphrase", async () => {
    expect((await POST(request("Bearer test-console-pass"))).status).toBe(200);
  });

  it("still accepts the app token when only it is configured", async () => {
    delete process.env.CONSOLE_PASSWORD;
    expect((await POST(request("Bearer test-app-token"))).status).toBe(200);
    expect((await POST(request("Bearer test-console-pass"))).status).toBe(401);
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

  it("defaults to English output when body is empty", async () => {
    await POST(request("Bearer test-app-token"));
    const body = sentBody();
    expect(body.session.audio.output.language).toBe("en");
    expect(body.session.audio.input.transcription.model).toBe("gpt-realtime-whisper");
  });

  it("uses the selected target language", async () => {
    await POST(request("Bearer test-app-token", { targetLanguage: "ru" }));
    expect(sentBody().session.audio.output.language).toBe("ru");
  });

  it("never sends a source/input language (OpenAI rejects it)", async () => {
    await POST(request("Bearer test-app-token", { sourceLanguage: "et", targetLanguage: "en" }));
    const audio = sentBody().session.audio;
    expect(audio.input.language).toBeUndefined();
    expect(audio.input.transcription.language).toBeUndefined();
  });

  it("rejects an unknown target language with 400 and does not call upstream", async () => {
    const res = await POST(request("Bearer test-app-token", { targetLanguage: "xx" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_target_language" });
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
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
