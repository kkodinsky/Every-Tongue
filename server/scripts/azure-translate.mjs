// Azure Speech translation spike — run a clip through the church's Azure Speech
// resource: transcribe the source, translate, and synthesize the result in a
// fixed neural voice. Proves the key/region work and lets us judge Azure's
// voice quality + Ukrainian/Nordic output before building the in-app engine.
//
// Run from server/ (keys from .env.local):
//   node --env-file=.env.local scripts/azure-translate.mjs <input.wav> <target> [source] [voice]
//
// Any common audio format works — it's auto-converted to the 16 kHz mono WAV
// Azure wants (via macOS afconvert).
//
// Examples:
//   node --env-file=.env.local scripts/azure-translate.mjs sermon.mp3 uk et-EE
//   node --env-file=.env.local scripts/azure-translate.mjs sermon.m4a sv et-EE sv-SE-SofieNeural
//
// Output: <input>.azure.<target>.wav

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { tmpdir } from "node:os";
import * as sdk from "microsoft-cognitiveservices-speech-sdk";

const KEY = process.env.AZURE_SPEECH_KEY;
const REGION = process.env.AZURE_SPEECH_REGION;

// Default neural voice per target language (fixed voice — this is the point).
const VOICES = {
  uk: "uk-UA-PolinaNeural", sv: "sv-SE-SofieNeural", no: "nb-NO-PernilleNeural",
  nb: "nb-NO-PernilleNeural", da: "da-DK-ChristelNeural", fi: "fi-FI-SelmaNeural",
  en: "en-US-JennyNeural", ru: "ru-RU-SvetlanaNeural", de: "de-DE-KatjaNeural",
};

function die(m) {
  console.error(`\n✗ ${m}`);
  process.exit(1);
}

const [input, target = "uk", source = "et-EE", voiceArg] = process.argv.slice(2);
if (!KEY || !REGION) die("AZURE_SPEECH_KEY / AZURE_SPEECH_REGION not set in .env.local");
if (!input) die("Usage: node --env-file=.env.local scripts/azure-translate.mjs <input.wav> <target> [source] [voice]");
const voice = voiceArg ?? VOICES[target] ?? "en-US-JennyNeural";

// Azure needs 16 kHz mono 16-bit PCM WAV; convert whatever was given.
let wavPath = input;
if (extname(input).toLowerCase() !== ".wav") {
  wavPath = join(tmpdir(), `azure-src-${basename(input, extname(input))}.wav`);
  try {
    execFileSync("afconvert", [input, wavPath, "-f", "WAVE", "-d", "LEI16@16000", "-c", "1"]);
  } catch (e) {
    die(`Could not convert ${input} to WAV (afconvert): ${e}`);
  }
  console.log(`  converted → ${wavPath}`);
}

const config = sdk.SpeechTranslationConfig.fromSubscription(KEY, REGION);
config.speechRecognitionLanguage = source; // e.g. et-EE, ru-RU
config.addTargetLanguage(target); // e.g. uk, sv
config.voiceName = voice; // enables synthesized speech output

const audioConfig = sdk.AudioConfig.fromWavFileInput(readFileSync(wavPath));
const recognizer = new sdk.TranslationRecognizer(config, audioConfig);

console.log(`→ Azure ${source} → ${target}  (voice ${voice})`);
const chunks = [];
recognizer.synthesizing = (_s, e) => {
  const audio = e.result.audio;
  if (audio && audio.byteLength) chunks.push(Buffer.from(audio));
};

recognizer.recognizeOnceAsync(
  (result) => {
    if (result.reason === sdk.ResultReason.TranslatedSpeech) {
      console.log(`  source:  ${result.text}`);
      console.log(`  ${target}: ${result.translations.get(target)}`);
      const out = join(dirname(input), `${basename(input, extname(input))}.azure.${target}.wav`);
      writeFileSync(out, Buffer.concat(chunks));
      console.log(`\n✓ Saved: ${out}  (${(Buffer.concat(chunks).length / 1024).toFixed(0)} KB)`);
    } else if (result.reason === sdk.ResultReason.NoMatch) {
      die("Azure could not recognize speech in the clip (check it's 16kHz mono WAV with clear speech).");
    } else {
      const c = sdk.CancellationDetails.fromResult(result);
      die(`Azure ${sdk.ResultReason[result.reason]}: ${c?.errorDetails ?? "no detail"}`);
    }
    recognizer.close();
  },
  (err) => die(`Recognition error: ${err}`),
);
