import { describe, expect, it } from "vitest";
import { exchangeSDP, TRANSLATIONS_CALLS_URL } from "./transport";

// Mirrors the Swift OpenAIRealtimeTransport contract: POST the offer as
// application/sdp authorized by the ephemeral secret; the body is the answer.
describe("exchangeSDP", () => {
  it("posts the offer and returns the answer SDP", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchFn: typeof fetch = async (url, init) => {
      seen = { url: String(url), init: init ?? {} };
      return new Response("v=0 answer", { status: 201 });
    };

    const answer = await exchangeSDP("v=0 offer", "ek_abc", fetchFn);

    expect(answer).toBe("v=0 answer");
    expect(seen!.url).toBe(TRANSLATIONS_CALLS_URL);
    expect(new Headers(seen!.init.headers).get("authorization")).toBe("Bearer ek_abc");
    expect(new Headers(seen!.init.headers).get("content-type")).toBe("application/sdp");
    expect(seen!.init.body).toBe("v=0 offer");
  });

  it("throws on a non-2xx status, carrying the status", async () => {
    const fetchFn: typeof fetch = async () => new Response("nope", { status: 403 });
    await expect(exchangeSDP("v=0", "ek", fetchFn)).rejects.toThrow(/403/);
  });

  it("throws on an empty answer", async () => {
    const fetchFn: typeof fetch = async () => new Response("", { status: 200 });
    await expect(exchangeSDP("v=0", "ek", fetchFn)).rejects.toThrow();
  });
});
