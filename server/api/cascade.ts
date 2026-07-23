// Accepts either the iOS app's baked token or the web console passphrase.
// Inlined per-file: every file under api/ is built as its own function, so a
// shared helper with no handler breaks the whole bundle.
function authorize(request: Request): boolean {
  const accepted = [process.env.APP_BEARER_TOKEN, process.env.CONSOLE_PASSWORD].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  const auth = request.headers.get("authorization");
  const presented = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  return presented !== null && accepted.includes(presented);
}

// Cascade translation for one audio chunk: OpenAI Whisper (transcribe source)
// → OpenAI (translate to target) → ElevenLabs TTS (speak in one fixed voice).
// This is the "OpenAI + ElevenLabs" engine's server side; both API keys stay
// here (never in the browser). Chunked, not streaming — the app posts a phrase
// at a time and plays back the returned audio.

const TRANSLATE_MODEL = "gpt-4o-mini";
const TTS_MODEL = "eleven_multilingual_v2";

const LANG_NAMES: Record<string, string> = {
  en: "English", uk: "Ukrainian", sv: "Swedish", no: "Norwegian", nb: "Norwegian",
  da: "Danish", fi: "Finnish", ru: "Russian", et: "Estonian", de: "German",
  es: "Spanish", fr: "French", pt: "Portuguese", it: "Italian", pl: "Polish",
};

async function upstreamError(prefix: string, res: Response): Promise<Error> {
  // OpenAI/ElevenLabs error bodies describe the problem and never contain our
  // keys, so surfacing a snippet is safe and makes 4xx/5xx debuggable.
  const detail = (await res.text().catch(() => "")).slice(0, 300);
  return new Error(`${prefix}_${res.status}: ${detail}`);
}

async function transcribe(audio: Blob, openaiKey: string): Promise<string> {
  const form = new FormData();
  // Preserve the real filename so Whisper reads the right container/codec —
  // hardcoding "chunk.webm" over an m4a/wav upload makes it reject with 400.
  const name = (audio as File).name || "chunk.webm";
  form.append("file", audio, name);
  form.append("model", "whisper-1");
  form.append("response_format", "json");
  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${openaiKey}` },
    body: form,
  });
  if (!res.ok) throw await upstreamError("stt", res);
  const body = (await res.json()) as { text?: string };
  return (body.text ?? "").trim();
}

async function translate(text: string, targetLanguage: string, openaiKey: string): Promise<string> {
  const targetName = LANG_NAMES[targetLanguage] ?? targetLanguage;
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${openaiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: TRANSLATE_MODEL,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content: `You are a translator for a church service. Translate the user's text into ${targetName}. Output ONLY the translation, no notes.`,
        },
        { role: "user", content: text },
      ],
    }),
  });
  if (!res.ok) throw await upstreamError("mt", res);
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return (body.choices?.[0]?.message?.content ?? "").trim();
}

async function firstVoiceId(elevenKey: string): Promise<string> {
  const res = await fetch("https://api.elevenlabs.io/v1/voices", { headers: { "xi-api-key": elevenKey } });
  if (!res.ok) throw await upstreamError("voices", res);
  const body = (await res.json()) as { voices?: { voice_id: string }[] };
  const id = body.voices?.[0]?.voice_id;
  if (!id) throw new Error("no_voices");
  return id;
}

async function speak(text: string, voiceId: string, elevenKey: string): Promise<string> {
  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`,
    {
      method: "POST",
      headers: { "xi-api-key": elevenKey, "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify({ text, model_id: TTS_MODEL }),
    },
  );
  if (!res.ok) throw await upstreamError("tts", res);
  return Buffer.from(await res.arrayBuffer()).toString("base64");
}

export async function POST(request: Request): Promise<Response> {
  if (!authorize(request)) return Response.json({ error: "unauthorized" }, { status: 401 });

  const openaiKey = process.env.OPENAI_API_KEY;
  const elevenKey = process.env.ELEVENLABS_API_KEY;
  if (!openaiKey || !elevenKey) return Response.json({ error: "server_misconfigured" }, { status: 500 });

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  const audio = form.get("audio");
  const targetLanguage = String(form.get("targetLanguage") ?? "en");
  const requestedVoice = form.get("voiceId") ? String(form.get("voiceId")) : null;
  if (!(audio instanceof Blob) || audio.size === 0) {
    return Response.json({ error: "no_audio" }, { status: 400 });
  }

  try {
    const sourceText = await transcribe(audio, openaiKey);
    // Silence / no speech in this chunk — return empty so the client skips it.
    if (!sourceText) return Response.json({ sourceText: "", translatedText: "", audioBase64: null });

    const translatedText = await translate(sourceText, targetLanguage, openaiKey);
    const voiceId = requestedVoice ?? (await firstVoiceId(elevenKey));
    const audioBase64 = translatedText ? await speak(translatedText, voiceId, elevenKey) : null;

    return Response.json({ sourceText, translatedText, audioBase64, voiceId });
  } catch (e) {
    // Stage errors are coded (stt_/mt_/tts_/voices_) so the client log is useful
    // without leaking upstream bodies or keys.
    return Response.json({ error: "cascade_failed", stage: (e as Error).message }, { status: 502 });
  }
}
