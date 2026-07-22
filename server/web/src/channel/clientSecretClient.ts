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
