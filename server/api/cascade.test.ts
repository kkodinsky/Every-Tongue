import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./cascade";

// Fakes for the three upstream calls, keyed by URL.
function stubFetch(overrides: Record<string, () => Response> = {}) {
  return vi.fn(async (url: string | URL) => {
    const u = String(url);
    if (u.includes("/audio/transcriptions")) {
      return (overrides.stt ?? (() => new Response(JSON.stringify({ text: "Tere" }), { status: 200 })))();
    }
    if (u.includes("/chat/completions")) {
      return (overrides.mt ??
        (() =>
          new Response(JSON.stringify({ choices: [{ message: { content: "Hello" } }] }), {
            status: 200,
          })))();
    }
    if (u.includes("/v1/voices")) {
      return (overrides.voices ??
        (() => new Response(JSON.stringify({ voices: [{ voice_id: "v1", name: "Rachel" }] }), { status: 200 })))();
    }
    if (u.includes("/text-to-speech/")) {
      return (overrides.tts ?? (() => new Response(Buffer.from("MP3"), { status: 200 })))();
    }
    throw new Error(`unexpected fetch: ${u}`);
  });
}

const req = (auth: string | undefined, fields: Record<string, string | Blob>) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return new Request("https://example.com/api/cascade", {
    method: "POST",
    headers: auth ? { authorization: auth } : {},
    body: form,
  });
};

const audio = () => new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" });

beforeEach(() => {
  process.env.CONSOLE_PASSWORD = "pass";
  process.env.OPENAI_API_KEY = "sk-openai";
  process.env.ELEVENLABS_API_KEY = "sk-eleven";
});

describe("POST /api/cascade", () => {
  it("rejects without a valid bearer", async () => {
    vi.stubGlobal("fetch", stubFetch());
    expect((await POST(req(undefined, { audio: audio() }))).status).toBe(401);
    expect((await POST(req("Bearer nope", { audio: audio() }))).status).toBe(401);
  });

  it("400s when no audio blob is provided", async () => {
    vi.stubGlobal("fetch", stubFetch());
    const res = await POST(req("Bearer pass", { targetLanguage: "en" }));
    expect(res.status).toBe(400);
  });

  it("runs transcribe → translate → speak and returns audio + texts", async () => {
    vi.stubGlobal("fetch", stubFetch());
    const res = await POST(req("Bearer pass", { audio: audio(), targetLanguage: "en", voiceId: "v1" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sourceText).toBe("Tere");
    expect(body.translatedText).toBe("Hello");
    expect(body.audioBase64).toBe(Buffer.from("MP3").toString("base64"));
    expect(body.voiceId).toBe("v1");
  });

  it("skips translate/speak and returns empty on a silent chunk", async () => {
    vi.stubGlobal("fetch", stubFetch({ stt: () => new Response(JSON.stringify({ text: "  " }), { status: 200 }) }));
    const res = await POST(req("Bearer pass", { audio: audio(), targetLanguage: "en" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.translatedText).toBe("");
    expect(body.audioBase64).toBeNull();
  });

  it("looks up the first voice when none is supplied", async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal("fetch", fetchMock);
    const res = await POST(req("Bearer pass", { audio: audio(), targetLanguage: "uk" }));
    const body = await res.json();
    expect(body.voiceId).toBe("v1");
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/v1/voices"))).toBe(true);
  });

  it("maps an upstream failure to 502 with a stage code", async () => {
    vi.stubGlobal("fetch", stubFetch({ tts: () => new Response("boom", { status: 500 }) }));
    const res = await POST(req("Bearer pass", { audio: audio(), targetLanguage: "en", voiceId: "v1" }));
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toBe("cascade_failed");
    expect(body.stage).toContain("tts_500");
  });
});
