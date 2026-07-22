const OPENAI_URL = "https://api.openai.com/v1/realtime/translations/client_secrets";

// The 13 output languages gpt-realtime-translate supports (docs verified
// 2026-07-19). A bad target would make OpenAI reject the whole session, so
// we reject it early with a clear 400 rather than burn an upstream call.
const OUTPUT_LANGUAGES = new Set([
  "en", "es", "pt", "fr", "ja", "ru", "zh", "de", "ko", "hi", "id", "vi", "it",
]);

// Session config for the translation model. Only the TARGET language is
// configurable: gpt-realtime-translate auto-detects the source and rejects
// every source/input language field (audio.input.language and
// audio.input.transcription.language both return unknown_parameter, verified
// 2026-07-19). The whisper transcription is kept on so source-transcript
// deltas flow (they drive the caption-gap latency readout).
function buildSessionConfig(targetLanguage: string) {
  return {
    session: {
      model: "gpt-realtime-translate",
      audio: {
        input: { transcription: { model: "gpt-realtime-whisper" } },
        output: { language: targetLanguage },
      },
    },
  };
}

export async function POST(request: Request): Promise<Response> {
  // Two accepted credentials, both interim shared secrets: APP_BEARER_TOKEN is
  // the random token baked into the iOS app; CONSOLE_PASSWORD is the memorable
  // passphrase a human types into the web operator console. Either is valid, so
  // adding the console passphrase never breaks the shipped iOS app. Empty
  // env values are ignored so an unset var can't authorize "Bearer ".
  const accepted = [process.env.APP_BEARER_TOKEN, process.env.CONSOLE_PASSWORD].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const auth = request.headers.get("authorization");
  const presented = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  if (presented === null || !accepted.includes(presented)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  let payload: Record<string, unknown> = {};
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === "object") {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // No or invalid body → defaults (English out, auto-detect in).
  }

  const rawTarget = payload.targetLanguage;
  const targetLanguage =
    typeof rawTarget === "string" && rawTarget ? rawTarget : "en";
  if (!OUTPUT_LANGUAGES.has(targetLanguage)) {
    return Response.json({ error: "bad_target_language" }, { status: 400 });
  }

  const sessionConfig = buildSessionConfig(targetLanguage);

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
