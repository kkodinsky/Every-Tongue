const GOOGLE_URL = "https://generativelanguage.googleapis.com/v1alpha/auth_tokens";

// Accepts either the iOS app's baked token or the web console passphrase.
// Inlined (not shared) because every file under api/ is built as its own
// function — a shared helper with no handler breaks the whole bundle.
function authorize(request: Request): boolean {
  const accepted = [process.env.APP_BEARER_TOKEN, process.env.CONSOLE_PASSWORD].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  const auth = request.headers.get("authorization");
  const presented = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  return presented !== null && accepted.includes(presented);
}

/// Mints a short-lived Gemini Live ephemeral token for the experimental
/// engine — the Google analogue of /api/client-secret, so the console never
/// holds the long-lived key. Defaults per Google: the token starts new
/// sessions for 1 minute and carries an open session for 30; `uses: 1` keeps
/// a leaked token single-session.
export async function POST(request: Request): Promise<Response> {
  if (!authorize(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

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
