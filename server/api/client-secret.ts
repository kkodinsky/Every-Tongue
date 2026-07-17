const OPENAI_URL = "https://api.openai.com/v1/realtime/client_secrets";

// Session config for the translation model. Field names verified against the
// OpenAI realtime translation docs at deploy time (Task 2) — if the docs
// disagree, the docs win and this body + its test get updated together.
const sessionConfig = {
  expires_after: { anchor: "created_at", seconds: 600 },
  session: {
    type: "realtime",
    model: "gpt-realtime-translate",
    output_modalities: ["audio"],
    audio: { output: { voice: "alloy" } },
    translation: { target_language: "en" },
  },
};

export async function POST(request: Request): Promise<Response> {
  const expected = process.env.APP_BEARER_TOKEN;
  const auth = request.headers.get("authorization");
  if (!expected || auth !== `Bearer ${expected}`) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const upstream = await fetch(OPENAI_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(sessionConfig),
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

  if (
    typeof body !== "object" ||
    body === null ||
    typeof (body as Record<string, unknown>).value !== "string" ||
    typeof (body as Record<string, unknown>).expires_at !== "number"
  ) {
    return Response.json({ error: "upstream_error" }, { status: 502 });
  }

  const typedBody = body as { value: string; expires_at: number };
  return Response.json({ clientSecret: typedBody.value, expiresAt: typedBody.expires_at });
}
