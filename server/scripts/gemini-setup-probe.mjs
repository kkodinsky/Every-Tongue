// Diagnostic: which optional setup fields does the Gemini live-translate
// PREVIEW model actually accept?
//
// The Live API caps a session's duration and hangs up — seen at the 2026-08-13
// conference as `1008 … GoAway signal once the session duration expired`, every
// ~10 minutes, killing a conference feed on a fixed clock. Google's documented
// cure is `contextWindowCompression`, which lifts the cap; `sessionResumption`
// then lets the replacement session continue the old one instead of starting
// cold.
//
// Neither can be shipped on faith. This model closes 1007 on ANY unknown setup
// field — that is how `inputAudioTranscription` inside generationConfig bit us
// on 2026-07-31 — so an unaccepted field would take EVERY session down instantly
// instead of every ten minutes. That trade is only safe with evidence, and this
// script is the evidence: it opens one socket per variant and reports whether
// `setupComplete` arrives or the socket closes 1007.
//
// No audio, no mic, nothing touching a live console. Safe to run mid-service.
//
//   GEMINI_API_KEY=... node scripts/gemini-setup-probe.mjs
//
// Copy any variant that passes into buildGeminiSetup() in web/src/lib/geminiLive.ts.

const KEY = process.env.GEMINI_API_KEY;
if (!KEY) throw new Error("GEMINI_API_KEY not set");

const MODEL = "models/gemini-3.5-live-translate-preview";
const URL = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(KEY)}`;
const TARGET = process.argv[2] ?? "et";

/// The shape the console ships today, field-verified 2026-07-31/08-09. The
/// control: if THIS fails the probe is broken, not the field under test.
const baseline = {
  model: MODEL,
  generationConfig: {
    responseModalities: ["AUDIO"],
    translationConfig: { targetLanguageCode: TARGET, echoTargetLanguage: false },
  },
  inputAudioTranscription: {},
  outputAudioTranscription: {},
};

const variants = [
  { name: "baseline (what we ship today)", setup: baseline },
  {
    name: "+ contextWindowCompression.slidingWindow  ← the cure for the 10-min cap",
    setup: { ...baseline, contextWindowCompression: { slidingWindow: {} } },
  },
  {
    name: "+ sessionResumption",
    setup: { ...baseline, sessionResumption: {} },
  },
  {
    name: "+ both",
    setup: {
      ...baseline,
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: {},
    },
  },
];

/// One socket, one setup message, one verdict. Resolves either way — a variant
/// that fails is a result, not an error.
function probe(setup) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL);
    const done = (verdict) => {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      clearTimeout(timer);
      resolve(verdict);
    };
    // A silent socket is its own answer: neither accepted nor rejected, which
    // would be the one result worth re-running by hand.
    const timer = setTimeout(() => done("TIMEOUT — no setupComplete, no close"), 15_000);

    ws.onopen = () => ws.send(JSON.stringify({ setup }));
    ws.onmessage = async (e) => {
      const text = typeof e.data === "string" ? e.data : await e.data.text();
      if (text.includes("setupComplete")) done("ACCEPTED");
    };
    ws.onclose = (e) => done(`REJECTED ${e.code}${e.reason ? ` — ${e.reason}` : ""}`);
    ws.onerror = () => {};
  });
}

console.log(`probing ${MODEL} (target ${TARGET})\n`);
for (const { name, setup } of variants) {
  const verdict = await probe(setup);
  console.log(`${verdict.startsWith("ACCEPTED") ? "✓" : "✗"} ${name}\n    ${verdict}\n`);
}
