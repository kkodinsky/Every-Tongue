import { authorizeBuiltinKeys } from "../lib/churchAuth";

const GOOGLE_URL = "https://generativelanguage.googleapis.com/v1alpha/auth_tokens";


/// Mints a short-lived Gemini Live ephemeral token for the experimental
/// engine — the Google analogue of /api/client-secret, so the console never
/// holds the long-lived key. Defaults per Google: the token starts new
/// sessions for 1 minute and carries an open session for 30; `uses: 1` keeps
/// a leaked token single-session.
export async function POST(request: Request): Promise<Response> {
  const auth = await authorizeBuiltinKeys(request);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    // Explicitly "not configured", not an upstream failure: the console falls
    // back to an operator-pasted key when it sees this.
    return Response.json({ error: "not_configured" }, { status: 501 });
  }

  const upstream = await fetch(GOOGLE_URL, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ uses: 1 }),
  });

  if (!upstream.ok) {
    return Response.json({ error: "upstream_error" }, { status: 502 });
  }

  let body: unknown;
  try {
    body = await upstream.json();
  } catch {
    return Response.json({ error: "upstream_error" }, { status: 502 });
  }

  const name = (body as Record<string, unknown> | null)?.name;
  if (typeof name !== "string" || name.length === 0) {
    return Response.json({ error: "upstream_error" }, { status: 502 });
  }

  const expireTime = (body as Record<string, unknown>).expireTime;
  return Response.json({
    token: name,
    ...(typeof expireTime === "string" ? { expiresAt: expireTime } : {}),
  });
}
