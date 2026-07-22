import { describe, expect, it } from "vitest";
import { ClientSecretError, fetchClientSecret } from "./clientSecretClient";

// Mirrors Tests/ClientSecretClientTests.swift against a fake fetch.
const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("fetchClientSecret", () => {
  it("posts the token and target language and parses the secret", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchFn: typeof fetch = async (url, init) => {
      seen = { url: String(url), init: init ?? {} };
      return jsonResponse(200, { clientSecret: "ek_abc", expiresAt: 1_753_000_000 });
    };

    const secret = await fetchClientSecret({ token: "tok", targetLanguage: "ru", fetchFn });

    expect(secret).toEqual({ value: "ek_abc", expiresAtMs: 1_753_000_000_000 });
    expect(seen!.url).toBe("/api/client-secret");
    expect(seen!.init.method).toBe("POST");
    expect(new Headers(seen!.init.headers).get("authorization")).toBe("Bearer tok");
    expect(JSON.parse(String(seen!.init.body))).toEqual({ targetLanguage: "ru" });
  });

  it("throws badStatus on a non-200, carrying the status", async () => {
    const fetchFn: typeof fetch = async () => jsonResponse(401, { error: "unauthorized" });
    await expect(fetchClientSecret({ token: "bad", targetLanguage: "en", fetchFn })).rejects.toMatchObject({
      kind: "badStatus",
      status: 401,
    });
  });

  it("throws malformed on a bad body", async () => {
    const fetchFn: typeof fetch = async () => jsonResponse(200, { nope: true });
    await expect(fetchClientSecret({ token: "tok", targetLanguage: "en", fetchFn })).rejects.toMatchObject({
      kind: "malformed",
    });
  });

  it("error is a ClientSecretError with a readable message", async () => {
    const fetchFn: typeof fetch = async () => jsonResponse(500, {});
    const error = await fetchClientSecret({ token: "tok", targetLanguage: "en", fetchFn }).catch((e) => e);
    expect(error).toBeInstanceOf(ClientSecretError);
    expect(String(error.message)).toContain("500");
  });
});
