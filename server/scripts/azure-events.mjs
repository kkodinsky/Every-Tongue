// Diagnostic: log the EXACT event sequence Azure's TranslationRecognizer emits
// during continuous recognition — which reasons fire, in what order, and how
// many audio bytes each carries. This is what the live app depends on, so it
// answers flush-timing questions with evidence instead of assumption.
//
//   node --env-file=.env.local scripts/azure-events.mjs /tmp/multi.wav uk et-EE

import { readFileSync } from "node:fs";
import * as sdk from "microsoft-cognitiveservices-speech-sdk";

const KEY = process.env.AZURE_SPEECH_KEY;
const REGION = process.env.AZURE_SPEECH_REGION;
const [input, target = "uk", source = "et-EE"] = process.argv.slice(2);
if (!KEY || !REGION) throw new Error("AZURE_SPEECH_KEY / AZURE_SPEECH_REGION not set");

const config = sdk.SpeechTranslationConfig.fromSubscription(KEY, REGION);
config.speechRecognitionLanguage = source;
config.addTargetLanguage(target);
config.voiceName = target === "uk" ? "uk-UA-PolinaNeural" : "en-US-JennyNeural";

const recognizer = new sdk.TranslationRecognizer(
  config,
  sdk.AudioConfig.fromWavFileInput(readFileSync(input)),
);

const t0 = Date.now();
const at = () => `+${String(Date.now() - t0).padStart(5)}ms`;
let synthChunks = 0;
let synthBytes = 0;
let firstHeader = null;

recognizer.synthesizing = (_s, e) => {
  const n = e.result.audio?.byteLength ?? 0;
  const reasonName = sdk.ResultReason[e.result.reason];
  if (n > 0 && firstHeader === null) {
    // Is it a RIFF/WAV container or raw PCM? decodeAudioData needs a container.
    firstHeader = Buffer.from(e.result.audio.slice(0, 4)).toString("latin1");
  }
  if (n > 0) {
    synthChunks++;
    synthBytes += n;
  }
  console.log(`${at()}  synthesizing   reason=${reasonName}(${e.result.reason})  bytes=${n}`);
};

recognizer.recognized = (_s, e) => {
  const reasonName = sdk.ResultReason[e.result.reason];
  const text = e.result.reason === sdk.ResultReason.TranslatedSpeech
    ? e.result.translations.get(target)
    : "";
  console.log(
    `${at()}  RECOGNIZED     reason=${reasonName}(${e.result.reason})  ` +
      `buffered_chunks=${synthChunks} buffered_bytes=${synthBytes}  "${text}"`,
  );
};

recognizer.canceled = (_s, e) => {
  console.log(`${at()}  canceled: ${e.reason} ${e.errorDetails ?? ""}`);
};
recognizer.sessionStopped = () => {
  console.log(`${at()}  sessionStopped`);
  console.log(`\n--- summary ---`);
  console.log(`first audio chunk starts with: ${JSON.stringify(firstHeader)} (expect "RIFF" for WAV)`);
  console.log(`total synth chunks=${synthChunks} bytes=${synthBytes}`);
  recognizer.close();
  process.exit(0);
};

recognizer.startContinuousRecognitionAsync(
  () => console.log(`${at()}  started continuous recognition (${source} → ${target})`),
  (e) => {
    console.error("start failed", e);
    process.exit(1);
  },
);

setTimeout(() => {
  console.log("timeout — stopping");
  recognizer.stopContinuousRecognitionAsync(() => process.exit(0), () => process.exit(1));
}, 45000);
