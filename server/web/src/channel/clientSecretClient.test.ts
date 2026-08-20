import { describe, expect, it } from "vitest";
import { ClientSecretError, mintClientSecretDirect } from "./clientSecretClient";

// The console's only credential path since 2026-08-19: the church's own key,
// posted straight to OpenAI. The server flow this file used to also cover
// (`fetchClientSecret` against our own /api/client-secret) went with the
// endpoint and the built-in key it minted against.
const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("mintClientSecretDirect", () => {
  it("posts the church's key to OpenAI and parses the secret", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchFn: typeof fetch = async (url, init) => {
      seen = { url: String(url), init: init ?? {} };
      return jsonResponse(200, { value: "ek_abc", expires_at: 1_753_000_000 });
    };

    const secret = await mintClientSecretDirect({ apiKey: "sk-church", targetLanguage: "ru", fetchFn });

    expect(secret).toEqual({ value: "ek_abc", expiresAtMs: 1_753_000_000_000 });
    // Straight to the provider. Nothing about a church's translation passes
    // through a server of ours, which is what lets a console work on a Sunday
    // when we are down.
    expect(seen!.url).toBe("https://api.openai.com/v1/realtime/translations/client_secrets");
    expect(seen!.init.method).toBe("POST");
    expect(new Headers(seen!.init.headers).get("authorization")).toBe("Bearer sk-church");
  });

  // Only the TARGET is configurable: gpt-realtime-translate auto-detects the
  // speaker and rejects every source-language field (verified 2026-07-19), so
  // sending one would fail the whole session rather than be ignored.
  it("sends the target language and no source language", async () => {
    let body: unknown;
    const fetchFn: typeof fetch = async (_url, init) => {
      body = JSON.parse(String(init!.body));
      return jsonResponse(200, { value: "ek", expires_at: 1 });
    };
    await mintClientSecretDirect({ apiKey: "sk", targetLanguage: "et", fetchFn });
    expect(body).toMatchObject({ session: { audio: { output: { language: "et" } } } });
    expect(JSON.stringify(body)).not.toContain("input.language");
  });

  // A rejected key is the one failure an operator can act on, so the status has
  // to survive to the store, which turns 401 into "your key was rejected".
  it("throws badStatus on a non-200, carrying the status", async () => {
    const fetchFn: typeof fetch = async () => jsonResponse(401, { error: "invalid_api_key" });
    await expect(
      mintClientSecretDirect({ apiKey: "bad", targetLanguage: "en", fetchFn }),
    ).rejects.toMatchObject({ kind: "badStatus", status: 401 });
  });

  it("throws malformed on a bad body", async () => {
    const fetchFn: typeof fetch = async () => jsonResponse(200, { nope: true });
    await expect(
      mintClientSecretDirect({ apiKey: "sk", targetLanguage: "en", fetchFn }),
    ).rejects.toMatchObject({ kind: "malformed" });
  });

  it("error is a ClientSecretError with a readable message", async () => {
    const fetchFn: typeof fetch = async () => jsonResponse(500, {});
    const error = await mintClientSecretDirect({
      apiKey: "sk",
      targetLanguage: "en",
      fetchFn,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ClientSecretError);
    expect(String(error.message)).toContain("500");
  });
});
