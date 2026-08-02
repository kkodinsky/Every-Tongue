/// Exchanges the operator bearer token for a short-lived OpenAI client secret
/// via the same-origin token endpoint. Port of ClientSecretClient.swift; the
/// endpoint is relative because the console is served by the same Vercel
/// project as api/client-secret.
export interface ClientSecret {
  value: string;
  expiresAtMs: number;
}

export class ClientSecretError extends Error {
  readonly kind: "badStatus" | "malformed";
  readonly status?: number;

  constructor(kind: "badStatus" | "malformed", status?: number) {
    super(kind === "badStatus" ? `Token server returned ${status}` : "Token server response was malformed");
    this.kind = kind;
    this.status = status;
  }
}

/// Mints the client secret directly from OpenAI with an operator-supplied API
/// key — the bring-your-own-billing path. Mirrors api/client-secret.ts's
/// session config exactly (only the target is configurable; source-language
/// fields are rejected upstream). OpenAI's realtime endpoints allow browser
/// calls (CORS verified 2026-08-02), so this never touches our server and the
/// usage lands on the operator's own account.
export async function mintClientSecretDirect(options: {
  apiKey: string;
  targetLanguage: string;
  fetchFn?: typeof fetch;
  url?: string;
}): Promise<ClientSecret> {
  const {
    apiKey,
    targetLanguage,
    fetchFn = fetch,
    url = "https://api.openai.com/v1/realtime/translations/client_secrets",
  } = options;

  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      session: {
        model: "gpt-realtime-translate",
        audio: {
          input: { transcription: { model: "gpt-realtime-whisper" } },
          output: { language: targetLanguage },
        },
      },
    }),
  });

  if (response.status !== 200) throw new ClientSecretError("badStatus", response.status);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ClientSecretError("malformed");
  }
  const record = body as Record<string, unknown> | null;
  if (
    typeof record !== "object" ||
    record === null ||
    typeof record.value !== "string" ||
    typeof record.expires_at !== "number"
  ) {
    throw new ClientSecretError("malformed");
  }
  return { value: record.value, expiresAtMs: record.expires_at * 1000 };
}

export async function fetchClientSecret(options: {
  token: string;
  targetLanguage: string;
  fetchFn?: typeof fetch;
  url?: string;
}): Promise<ClientSecret> {
  const { token, targetLanguage, fetchFn = fetch, url = "/api/client-secret" } = options;

  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    // Only the target language is configurable; the model auto-detects the
    // speaker's language (source-language fields are rejected upstream).
    body: JSON.stringify({ targetLanguage }),
  });

  if (response.status !== 200) throw new ClientSecretError("badStatus", response.status);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ClientSecretError("malformed");
  }
  const record = body as Record<string, unknown> | null;
  if (
    typeof record !== "object" ||
    record === null ||
    typeof record.clientSecret !== "string" ||
    typeof record.expiresAt !== "number"
  ) {
    throw new ClientSecretError("malformed");
  }
  return { value: record.clientSecret, expiresAtMs: record.expiresAt * 1000 };
}
