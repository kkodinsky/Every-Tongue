// ElevenLabs Dubbing spike — push a real audio clip through the Dubbing API
// (transcribe + translate + voice in one call) and save the dubbed audio so we
// can judge quality/voice/language on real church content, via the API rather
// than the studio.
//
// Run from server/ with the key loaded from .env.local:
//   node --env-file=.env.local scripts/eleven-dub.mjs <input-audio> <target-lang> [source-lang]
//
// Examples:
//   node --env-file=.env.local scripts/eleven-dub.mjs sermon.mp3 en
//   node --env-file=.env.local scripts/eleven-dub.mjs sermon.mp3 uk          (Ukrainian out)
//   node --env-file=.env.local scripts/eleven-dub.mjs sermon.mp3 sv et        (Swedish out, Estonian in)
//
// Output: <input>.<target-lang>.mp3 next to the input file.

import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

const API = "https://api.elevenlabs.io/v1/dubbing";
const KEY = process.env.ELEVENLABS_API_KEY;

function die(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

const [inputPath, targetLang = "en", sourceLang = "auto"] = process.argv.slice(2);
if (!KEY) die("ELEVENLABS_API_KEY not set. Run with: node --env-file=.env.local scripts/eleven-dub.mjs …");
if (!inputPath) die("Usage: node --env-file=.env.local scripts/eleven-dub.mjs <input-audio> <target-lang> [source-lang]");

const headers = { "xi-api-key": KEY };

async function main() {
  console.log(`→ Dubbing "${inputPath}"  ${sourceLang} → ${targetLang}`);

  const bytes = await readFile(inputPath).catch(() => die(`Can't read input file: ${inputPath}`));
  const form = new FormData();
  form.append("file", new Blob([bytes]), basename(inputPath));
  form.append("target_lang", targetLang);
  form.append("source_lang", sourceLang);
  form.append("num_speakers", "0"); // 0 = auto-detect speaker count

  // 1) Create the dubbing job.
  const createRes = await fetch(API, { method: "POST", headers, body: form });
  const createText = await createRes.text();
  if (!createRes.ok) die(`Create failed (HTTP ${createRes.status}): ${createText}`);
  const { dubbing_id: id, expected_duration_sec } = JSON.parse(createText);
  console.log(`  job ${id} created (est. ~${Math.round(expected_duration_sec ?? 0)}s to process)`);

  // 2) Poll until dubbed / failed (cap ~5 min).
  const deadline = Date.now() + 5 * 60 * 1000;
  let status = "dubbing";
  while (status !== "dubbed") {
    if (Date.now() > deadline) die("Timed out waiting for the dub (over 5 min).");
    await new Promise((r) => setTimeout(r, 3000));
    const metaRes = await fetch(`${API}/${id}`, { headers });
    const metaText = await metaRes.text();
    if (!metaRes.ok) die(`Status check failed (HTTP ${metaRes.status}): ${metaText}`);
    const meta = JSON.parse(metaText);
    status = meta.status;
    process.stdout.write(`  status: ${status}\r`);
    if (status === "failed") die(`Dubbing failed: ${meta.error ?? JSON.stringify(meta)}`);
  }
  console.log("\n  dubbed ✓");

  // 3) Download the dubbed audio for the target language.
  const audioRes = await fetch(`${API}/${id}/audio/${targetLang}`, { headers });
  if (!audioRes.ok) die(`Audio download failed (HTTP ${audioRes.status}): ${await audioRes.text()}`);
  const audio = Buffer.from(await audioRes.arrayBuffer());

  const out = join(dirname(inputPath), `${basename(inputPath, extname(inputPath))}.${targetLang}.mp3`);
  await writeFile(out, audio);
  console.log(`\n✓ Saved: ${out}  (${(audio.length / 1024).toFixed(0)} KB) — open it and have a listen.`);
}

main().catch((e) => die(e?.message ?? String(e)));
