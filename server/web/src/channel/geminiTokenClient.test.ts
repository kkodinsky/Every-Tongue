import { describe, expect, it, vi } from "vitest";
import { fetchGeminiAccess } from "./geminiTokenClient";

const deps = (fetchFn: typeof fetch, localKey: string | null = null) => ({
  operatorToken: "op-token",
  localKey,
  fetchFn,
});

describe("fetchGeminiAccess", () => {
  it("an operator-pasted key wins outright — no server round-trip at all", async () => {
    const fetchFn = vi.fn();
    const access = await fetchGeminiAccess(deps(fetchFn as unknown as typeof fetch, "local-key"));
    expect(access).toEqual({ kind: "apiKey", value: "local-key" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("without a local key, mints the server's ephemeral token", async () => {
    const fetchFn = vi.fn(
      async () => new Response(JSON.stringify({ token: "auth_tokens/abc" }), { status: 200 }),
    );
    const access = await fetchGeminiAccess(deps(fetchFn as typeof fetch));
    expect(access).toEqual({ kind: "ephemeral", value: "auth_tokens/abc" });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/gemini-token");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer op-token");
  });

  it("explains itself when neither server key nor local key exists (501/404/offline)", async () => {
    for (const fetchFn of [
      vi.fn(async () => new Response("{}", { status: 501 })),
      vi.fn(async () => new Response("", { status: 404 })),
      vi.fn(async () => {
        throw new Error("offline");
      }),
    ]) {
      await expect(fetchGeminiAccess(deps(fetchFn as unknown as typeof fetch))).rejects.toThrow(
        /set GEMINI_API_KEY on the server or paste a key/,
      );
    }
  });

  it("reports auth failures as their own problem, not a missing key", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 401 }));
    await expect(fetchGeminiAccess(deps(fetchFn as typeof fetch))).rejects.toThrow(/failed \(401\)/);
  });

  it("rejects a 200 with no token in it", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 }));
    await expect(fetchGeminiAccess(deps(fetchFn as typeof fetch))).rejects.toThrow(/no token/);
  });
});
