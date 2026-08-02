/// Access for the experimental Gemini engine. An operator-pasted key WINS
/// (bring-your-own-billing — usage lands on their account, and the console
/// talks straight to Google); otherwise a short-lived ephemeral token is
/// minted from /api/gemini-token (the Google analogue of the OpenAI
/// client-secret flow). Ephemeral connects with `access_token=` on the
/// Constrained endpoint, a raw key with `key=` — geminiWsUrl pairs them.
export interface GeminiAccess {
  kind: "ephemeral" | "apiKey";
  value: string;
}

export interface GeminiAccessDeps {
  operatorToken: string;
  localKey: string | null;
  tokenUrl?: string;
  fetchFn?: typeof fetch;
}

export async function fetchGeminiAccess(deps: GeminiAccessDeps): Promise<GeminiAccess> {
  // The operator's own key takes priority — no server round-trip at all.
  if (deps.localKey) return { kind: "apiKey", value: deps.localKey };

  const fetchFn = deps.fetchFn ?? fetch;
  let response: Response | null = null;
  try {
    response = await fetchFn(deps.tokenUrl ?? "/api/gemini-token", {
      method: "POST",
      headers: { Authorization: `Bearer ${deps.operatorToken}` },
    });
  } catch {
    // Network failure reaching our own server: the local key can still work
    // (it talks straight to Google), so treat it like "server unavailable".
    response = null;
  }

  if (response?.ok) {
    const body = (await response.json().catch(() => null)) as { token?: unknown } | null;
    if (typeof body?.token === "string" && body.token.length > 0) {
      return { kind: "ephemeral", value: body.token };
    }
    throw new Error("Gemini token endpoint returned no token");
  }

  if (response === null || response.status === 501 || response.status === 404) {
    throw new Error(
      "No Gemini key available — set GEMINI_API_KEY on the server or paste a key in Settings.",
    );
  }
  throw new Error(`Gemini token request failed (${response.status})`);
}
