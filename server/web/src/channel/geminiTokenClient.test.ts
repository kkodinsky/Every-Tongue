import { describe, expect, it, vi } from "vitest";
import { fetchGeminiAccess } from "./geminiTokenClient";

const deps = (fetchFn: typeof fetch, localKey: string | null = null) => ({
  operatorToken: "op-token",
  localKey,
  fetchFn,
});

describe("fetchGeminiAccess", () => {
  it("prefers the server's ephemeral token", async () => {
    const fetchFn = vi.fn(
      async () => new Response(JSON.stringify({ token: "auth_tokens/abc" }), { status: 200 }),
    );
    const access = await fetchGeminiAccess(deps(fetchFn as typeof fetch, "local-key"));
    expect(access).toEqual({ kind: "ephemeral", value: "auth_tokens/abc" });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/gemini-token");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer op-token");
  });

  it("falls back to the pasted key when the server has none (501)", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 501 }));
    const access = await fetchGeminiAccess(deps(fetchFn as typeof fetch, "local-key"));
    expect(access).toEqual({ kind: "apiKey", value: "local-key" });
  });

  it("falls back on 404 (deploy predates the endpoint) and on network failure", async () => {
    const notFound = vi.fn(async () => new Response("", { status: 404 }));
    expect(await fetchGeminiAccess(deps(notFound as typeof fetch, "k"))).toEqual({
      kind: "apiKey",
      value: "k",
    });
    const down = vi.fn(async () => {
      throw new Error("offline");
    });
    expect(await fetchGeminiAccess(deps(down as unknown as typeof fetch, "k"))).toEqual({
      kind: "apiKey",
      value: "k",
    });
  });

  it("explains itself when neither server key nor local key exists", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 501 }));
    await expect(fetchGeminiAccess(deps(fetchFn as typeof fetch))).rejects.toThrow(
      /set GEMINI_API_KEY on the server or paste a key/,
    );
  });

  it("does NOT fall back on auth failures — a bad operator token is its own problem", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 401 }));
    await expect(fetchGeminiAccess(deps(fetchFn as typeof fetch, "local-key"))).rejects.toThrow(
      /failed \(401\)/,
    );
  });

  it("rejects a 200 with no token rather than silently using the local key", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 }));
    await expect(fetchGeminiAccess(deps(fetchFn as typeof fetch, "local-key"))).rejects.toThrow(
      /no token/,
    );
  });
});
