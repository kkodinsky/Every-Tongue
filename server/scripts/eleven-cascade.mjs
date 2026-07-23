// OpenAI + ElevenLabs cascade spike — the pipeline the LIVE app would use.
// Takes an audio clip and runs: OpenAI Whisper (transcribe source) → OpenAI
// (translate to target) → ElevenLabs TTS (speak in ONE fixed voice you pick).
// Unlike the dubbing script, this uses a fixed TTS voice — so it can't flip
// genders, and it's exactly what the live console would sound like.
//
// Run from server/ (needs BOTH keys in .env.local):
//   node --env-file=.env.local scripts/eleven-cascade.mjs <input-audio> <target-lang> [voice-id]
//
// Examples:
//   node --env-file=.env.local scripts/eleven-cascade.mjs sermon.mp3 en
//   node --env-file=.env.local scripts/eleven-cascade.mjs sermon.mp3 uk        (Ukrainian out)
//   node --env-file=.env.local scripts/eleven-cascade.mjs sermon.mp3 sv
//
// Output: <input>.cascade.<target-lang>.mp3 next to the input.
// Optional env overrides: OPENAI_TRANSLATE_MODEL, ELEVEN_TTS_MODEL, ELEVEN_VOICE_ID.

import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

const OPENAI_KEY = process.env.OPENAI_API_KEY;
const ELEVEN_KEY = process.env.ELEVENLABS_API_KEY;
const TRANSLATE_MODEL = process.env.OPENAI_TRANSLATE_MODEL ?? "gpt-4o-mini";
const TTS_MODEL = process.env.ELEVEN_TTS_MODEL ?? "eleven_multilingual_v2";

const LANG_NAMES = {
  en: "English", uk: "Ukrainian", sv: "Swedish", no: "Norwegian", nb: "Norwegian",
  da: "Danish", fi: "Finnish", ru: "Russian", et: "Estonian", de: "German",
  es: "Spanish", fr: "French", pt: "Portuguese", it: "Italian", pl: "Polish",
};

function die(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

const [inputPath, targetLang = "en", voiceIdArg] = process.argv.slice(2);
if (!OPENAI_KEY) die("OPENAI_API_KEY not set in .env.local (needed for transcribe + translate).");
if (!ELEVEN_KEY) die("ELEVENLABS_API_KEY not set in .env.local (needed for the voice).");
if (!inputPath) die("Usage: node --env-file=.env.local scripts/eleven-cascade.mjs <input-audio> <target-lang> [voice-id]");

const targetName = LANG_NAMES[targetLang] ?? targetLang;

async function transcribe(bytes) {
  const form = new FormData();
  form.append("file", new Blob([bytes]), basename(inputPath));
  form.append("model", "whisper-1");
  form.append("response_format", "json");
  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_KEY}` },
    body: form,
  });
  const text = await res.text();
  if (!res.ok) die(`Transcription failed (HTTP ${res.status}): ${text}`);
  return JSON.parse(text).text?.trim() ?? "";
}

async function translate(sourceText) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: TRANSLATE_MODEL,
      messages: [
        {
          role: "system",
          content: `You are a translator for a church service. Translate the user's text into ${targetName}. Output ONLY the translation, no notes.`,
        },
        { role: "user", content: sourceText },
      ],
      temperature: 0.2,
    }),
  });
  const text = await res.text();
  if (!res.ok) die(`Translation failed (HTTP ${res.status}): ${text}`);
  return JSON.parse(text).choices?.[0]?.message?.content?.trim() ?? "";
}

async function pickVoiceId() {
  if (voiceIdArg) return voiceIdArg;
  if (process.env.ELEVEN_VOICE_ID) return process.env.ELEVEN_VOICE_ID;
  const res = await fetch("https://api.elevenlabs.io/v1/voices", { headers: { "xi-api-key": ELEVEN_KEY } });
  const text = await res.text();
  if (!res.ok) die(`Could not list voices (HTTP ${res.status}): ${text}`);
  const voices = JSON.parse(text).voices ?? [];
  if (voices.length === 0) die("No voices on this ElevenLabs account.");
  console.log(`  using voice "${voices[0].name}" (${voices[0].voice_id}) — pass a voice-id arg to change it`);
  return voices[0].voice_id;
}

async function speak(text, voiceId) {
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": ELEVEN_KEY, "Content-Type": "application/json", Accept: "audio/mpeg" },
    body: JSON.stringify({ text, model_id: TTS_MODEL }),
  });
  if (!res.ok) die(`TTS failed (HTTP ${res.status}): ${await res.text()}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  console.log(`→ Cascade "${inputPath}"  →  ${targetName}`);
  const bytes = await readFile(inputPath).catch(() => die(`Can't read input file: ${inputPath}`));

  console.log("  [1/3] transcribing (OpenAI Whisper)…");
  const source = await transcribe(bytes);
  console.log(`        source: ${source.slice(0, 200)}${source.length > 200 ? "…" : ""}`);

  console.log(`  [2/3] translating → ${targetName} (${TRANSLATE_MODEL})…`);
  const translated = await translate(source);
  console.log(`        ${targetName}: ${translated.slice(0, 200)}${translated.length > 200 ? "…" : ""}`);

  console.log(`  [3/3] speaking (ElevenLabs ${TTS_MODEL})…`);
  const voiceId = await pickVoiceId();
  const audio = await speak(translated, voiceId);

  const out = join(dirname(inputPath), `${basename(inputPath, extname(inputPath))}.cascade.${targetLang}.mp3`);
  await writeFile(out, audio);
  console.log(`\n✓ Saved: ${out}  (${(audio.length / 1024).toFixed(0)} KB) — one steady voice, no gender flipping.`);
}

main().catch((e) => die(e?.message ?? String(e)));
