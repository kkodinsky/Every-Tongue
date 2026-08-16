import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./speech-token";

const req = (auth?: string) =>
  new Request("https://example.com/api/speech-token", {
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
  process.env.CONSOLE_PASSWORD = "pass";
  process.env.AZURE_SPEECH_KEY = "az-key";
  process.env.AZURE_SPEECH_REGION = "swedencentral";
  vi.stubGlobal("fetch", vi.fn(async () => new Response("azure.jwt.token", { status: 200 })));
});

describe("POST /api/speech-token", () => {
  it("rejects without a valid bearer", async () => {
    expect((await POST(req())).status).toBe(401);
    expect((await POST(req("Bearer nope"))).status).toBe(401);
  });

  it("mints a token and returns it with the region", async () => {
    const res = await POST(req("Bearer pass"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ token: "azure.jwt.token", region: "swedencentral" });
  });

  it("calls the region's issueToken endpoint with the subscription key", async () => {
    await POST(req("Bearer pass"));
    const mock = fetch as unknown as ReturnType<typeof vi.fn>;
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe("https://swedencentral.api.cognitive.microsoft.com/sts/v1.0/issueToken");
    expect(init.headers["Ocp-Apim-Subscription-Key"]).toBe("az-key");
  });

  it("500s when Azure env is missing", async () => {
    delete process.env.AZURE_SPEECH_KEY;
    expect((await POST(req("Bearer pass"))).status).toBe(500);
  });

  it("502s when Azure rejects the key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 401 })));
    expect((await POST(req("Bearer pass"))).status).toBe(502);
  });
});
