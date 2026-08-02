/// Go/no-go spike for BYOD listener streaming: does a web page keep playing
/// audio when an iPhone locks or the user switches apps?
///
/// Native listener apps (AudioFetch, MobileConnect, LiveVoice) hold background
/// audio entitlements. A web page does not, and iOS has historically suspended
/// WebRTC media on backgrounding. If mode B below cannot survive a locked
/// screen, browser-based listening is dead for a 40-minute sermon and the
/// answer is a hardware box — worth one afternoon to find out before building
/// a product on the assumption.
///
/// Three modes, so a failure is attributable rather than mysterious:
///   A · media element — control. Known to background on iOS (music sites work).
///   B · WebRTC        — the path a real listener stream uses. The decision.
///   C · Web Audio     — negative control. Expected to suspend.
///
/// Measurement is monotonic counters sampled at two operator-pressed marks, NOT
/// a timer: background throttling would corrupt any interval-based sampling,
/// and visibility events are not uniformly reliable across iOS versions. Wall
/// time is Date.now(); "audio time" is how far each mode's audio actually
/// advanced. Their ratio is the answer.

const SAMPLE_RATE = 8000;
/// Caps a run at five minutes. Longer than any test window, small enough that
/// generating it on a phone is instant (~5 MB).
const TONE_SECONDS = 300;
const OPUS_CLOCK_RATE = 48000;

type ModeId = "A" | "B" | "C";

/// One measurable audio path. `progress()` returns cumulative seconds of audio
/// actually played/received since the mode started — monotonic, so it can be
/// read once before backgrounding and once after.
interface Mode {
  readonly id: ModeId;
  running: boolean;
  progress(): Promise<number | null>;
}

// ---------------------------------------------------------------- WAV sources

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

/// A mono 16-bit WAV built in memory, so the page stays self-contained (no
/// asset to host, no CDN — it must run from anywhere over HTTPS).
function makeWav(seconds: number, sample: (t: number) => number): string {
  const frames = Math.floor(SAMPLE_RATE * seconds);
  const buffer = new ArrayBuffer(44 + frames * 2);
  const view = new DataView(buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + frames * 2, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) {
    const v = Math.max(-1, Math.min(1, sample(i / SAMPLE_RATE)));
    view.setInt16(44 + i * 2, v * 32767, true);
  }
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

/// A blip on every second so the operator can hear whether audio is alive with
/// the screen dark, over a continuous low carrier. The carrier matters: Opus
/// DTX stops transmitting during true silence, which would stall the WebRTC
/// sample counter and read as a suspension that never happened.
const toneUrl = makeWav(
  TONE_SECONDS,
  (t) => (t % 1 < 0.08 ? Math.sin(2 * Math.PI * 660 * t) * 0.22 : 0) + Math.sin(2 * Math.PI * 110 * t) * 0.008,
);
const silenceUrl = makeWav(2, () => 0);

// ------------------------------------------------------------------- plumbing

const logEl = document.getElementById("log") as HTMLDivElement;
const resultsEl = document.getElementById("results") as HTMLTableSectionElement;
const windowStateEl = document.getElementById("windowState") as HTMLElement;
const beginBtn = document.getElementById("beginWindow") as HTMLButtonElement;
const endBtn = document.getElementById("endWindow") as HTMLButtonElement;
const mediaSessionOpt = document.getElementById("optMediaSession") as HTMLInputElement;
const keepaliveOpt = document.getElementById("optKeepalive") as HTMLInputElement;

const started = performance.now();

function log(message: string): void {
  const at = ((performance.now() - started) / 1000).toFixed(2).padStart(7, " ");
  logEl.textContent += `${at}s  ${message}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function watchElement(el: HTMLAudioElement, label: string): void {
  for (const evt of ["play", "playing", "pause", "waiting", "stalled", "suspend", "ended", "error"]) {
    el.addEventListener(evt, () => log(`${label}: ${evt}`));
  }
}

/// iOS rejects play() outside a user gesture and, on some versions, silently
/// after backgrounding. A swallowed rejection here would look like a suspension
/// in the results, so it is always logged.
function play(el: HTMLAudioElement, label: string): void {
  el.play().then(
    () => log(`${label}: play() resolved`),
    (e: unknown) => log(`${label}: play() REJECTED — ${String(e)}`),
  );
}

/// `src` is null for the WebRTC receiver, which gets a srcObject later —
/// assigning an empty src instead makes the element fail to load immediately.
function audioElement(src: string | null, loop = false): HTMLAudioElement {
  const el = document.createElement("audio");
  if (src !== null) el.src = src;
  el.loop = loop;
  el.preload = "auto";
  document.body.appendChild(el);
  return el;
}

// ------------------------------------------------------------- A · media el.

const elementAudio = audioElement(toneUrl);
watchElement(elementAudio, "A");

const modeA: Mode = {
  id: "A",
  running: false,
  progress: async () => elementAudio.currentTime,
};

// ----------------------------------------------------------------- B · WebRTC

/// Source for the sent track. Preferring a media element's captureStream() over
/// an oscillator is deliberate: an AudioContext source would itself suspend when
/// the page backgrounds, so a dead receiver could not be distinguished from a
/// dead sender. Mode A establishes that media elements keep running, which makes
/// this a clean test of the *receive* path. Falls back to Web Audio where
/// captureStream is missing, and says so — the result is then confounded.
const rtcSource = audioElement(toneUrl);
watchElement(rtcSource, "B-src");
const rtcRemote = audioElement(null);
rtcRemote.autoplay = true;
watchElement(rtcRemote, "B-remote");

let receiver: RTCPeerConnection | null = null;
let rtcConfounded = false;
let rtcDegradedMetric = false;
let rtcFallbackContext: AudioContext | null = null;

function captureFrom(el: HTMLAudioElement): MediaStream | null {
  const anyEl = el as HTMLAudioElement & {
    captureStream?: () => MediaStream;
    mozCaptureStream?: () => MediaStream;
  };
  try {
    if (typeof anyEl.captureStream === "function") return anyEl.captureStream();
    if (typeof anyEl.mozCaptureStream === "function") return anyEl.mozCaptureStream();
  } catch (e) {
    log(`B: captureStream threw — ${String(e)}`);
  }
  return null;
}

async function startWebrtc(): Promise<void> {
  play(rtcSource, "B-src");

  let source = captureFrom(rtcSource);
  if (source) {
    log("B: source = media element captureStream (clean test)");
  } else {
    rtcConfounded = true;
    log("B: captureStream unavailable — falling back to Web Audio source");
    log("B: WARNING result is confounded; sender may suspend alongside receiver");
    const ctx = new AudioContext();
    rtcFallbackContext = ctx;
    await ctx.resume().catch(() => {});
    const osc = ctx.createOscillator();
    osc.frequency.value = 440;
    const dest = ctx.createMediaStreamDestination();
    osc.connect(dest);
    osc.start();
    source = dest.stream;
  }

  const sender = new RTCPeerConnection();
  const recv = new RTCPeerConnection();
  receiver = recv;

  sender.onicecandidate = (e) => e.candidate && void recv.addIceCandidate(e.candidate);
  recv.onicecandidate = (e) => e.candidate && void sender.addIceCandidate(e.candidate);
  recv.onconnectionstatechange = () => log(`B: receiver connection ${recv.connectionState}`);
  recv.ontrack = (e) => {
    const stream = e.streams[0];
    if (!stream) return;
    rtcRemote.srcObject = stream;
    play(rtcRemote, "B-remote");
  };

  const track = source.getAudioTracks()[0];
  if (!track) throw new Error("no audio track from source");
  sender.addTrack(track, source);

  const offer = await sender.createOffer();
  await sender.setLocalDescription(offer);
  await recv.setRemoteDescription(offer);
  const answer = await recv.createAnswer();
  await recv.setLocalDescription(answer);
  await sender.setRemoteDescription(answer);
  log("B: loopback peer connection negotiated");
}

/// Seconds of REAL audio the receiver has taken in.
///
/// totalSamplesReceived alone is a trap: it counts packet-loss concealment, so
/// a stalled stream keeps incrementing it while the jitter buffer synthesises
/// filler. A dead link then reads as a perfect 100% — which is exactly how the
/// 2026-08-02 iPhone run produced a false "survived". concealedSamples is
/// subtracted so the figure reflects audio that actually arrived.
///
/// The element clock is a last-resort fallback and is NOT equivalent: a
/// MediaStream-backed element advances currentTime on its own playback clock
/// whether or not packets are arriving. It is reported as degraded.
async function webrtcProgress(): Promise<number | null> {
  if (!receiver) return null;
  const stats = await receiver.getStats();
  let samples: number | null = null;
  let concealed = 0;
  let clockRate = OPUS_CLOCK_RATE;
  const codecs = new Map<string, number>();
  stats.forEach((report) => {
    const r = report as unknown as Record<string, unknown>;
    if (r["type"] === "codec" && typeof r["clockRate"] === "number") {
      codecs.set(String(r["id"]), r["clockRate"]);
    }
  });
  stats.forEach((report) => {
    const r = report as unknown as Record<string, unknown>;
    if (r["type"] !== "inbound-rtp" || r["kind"] !== "audio") return;
    if (typeof r["totalSamplesReceived"] === "number") samples = r["totalSamplesReceived"];
    if (typeof r["concealedSamples"] === "number") concealed = r["concealedSamples"];
    const codecId = r["codecId"];
    if (typeof codecId === "string") clockRate = codecs.get(codecId) ?? clockRate;
  });
  if (samples !== null) return Math.max(0, samples - concealed) / clockRate;
  if (!rtcDegradedMetric) {
    rtcDegradedMetric = true;
    log("B: no totalSamplesReceived — falling back to element clock (unreliable)");
  }
  return rtcRemote.currentTime || null;
}

const modeB: Mode = { id: "B", running: false, progress: webrtcProgress };

// --------------------------------------------------------------- C · WebAudio

let webAudioContext: AudioContext | null = null;

const modeC: Mode = {
  id: "C",
  running: false,
  progress: async () => webAudioContext?.currentTime ?? null,
};

async function startWebAudio(): Promise<void> {
  const ctx = new AudioContext();
  webAudioContext = ctx;
  ctx.onstatechange = () => log(`C: AudioContext ${ctx.state}`);
  await ctx.resume().catch(() => {});
  const osc = ctx.createOscillator();
  osc.frequency.value = 880;
  const gain = ctx.createGain();
  // Blip once a second, matching the WAV, so all three modes sound alike.
  gain.gain.value = 0;
  const now = ctx.currentTime;
  for (let i = 0; i < TONE_SECONDS; i++) {
    gain.gain.setValueAtTime(0.18, now + i);
    gain.gain.setValueAtTime(0, now + i + 0.08);
  }
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  log(`C: AudioContext ${ctx.state}`);
}

// ------------------------------------------------------------------ workaround

const keepalive = audioElement(silenceUrl, true);

function applyKeepalive(): void {
  if (keepaliveOpt.checked) {
    play(keepalive, "keepalive");
  } else {
    keepalive.pause();
  }
}
keepaliveOpt.addEventListener("change", applyKeepalive);

function applyMediaSession(): void {
  const nav = navigator as Navigator & { mediaSession?: MediaSession };
  if (!nav.mediaSession) {
    log("mediaSession: unsupported");
    return;
  }
  if (!mediaSessionOpt.checked) {
    nav.mediaSession.metadata = null;
    return;
  }
  nav.mediaSession.metadata = new MediaMetadata({
    title: "Background audio spike",
    artist: "ChurchLiveTranslate",
  });
  for (const action of ["play", "pause"] as const) {
    try {
      nav.mediaSession.setActionHandler(action, () => log(`mediaSession: ${action}`));
    } catch {
      /* action unsupported on this browser */
    }
  }
  log("mediaSession: metadata set");
}
mediaSessionOpt.addEventListener("change", applyMediaSession);

// ---------------------------------------------------------------- measurement

const modes: Mode[] = [modeA, modeB, modeC];
const marks = new Map<ModeId, number>();
let windowWallStart: number | null = null;

async function beginWindow(): Promise<void> {
  const running = modes.filter((m) => m.running);
  if (running.length === 0) {
    log("window: nothing running — start a mode first");
    return;
  }
  marks.clear();
  for (const mode of running) {
    const value = await mode.progress();
    if (value === null) {
      log(`window: ${mode.id} reported no progress figure; excluded`);
      continue;
    }
    marks.set(mode.id, value);
  }
  windowWallStart = Date.now();
  beginBtn.disabled = true;
  endBtn.disabled = false;
  windowStateEl.textContent = "open — lock the phone now";
  windowStateEl.classList.add("armed");
  log(`window: OPEN with ${[...marks.keys()].join(", ")}`);
}

function verdict(ratio: number): { text: string; cls: string } {
  if (ratio >= 0.9) return { text: "survived", cls: "v-ok" };
  if (ratio <= 0.1) return { text: "suspended", cls: "v-bad" };
  return { text: "partial", cls: "v-warn" };
}

async function endWindow(): Promise<void> {
  if (windowWallStart === null) return;
  const wall = (Date.now() - windowWallStart) / 1000;
  windowWallStart = null;
  beginBtn.disabled = false;
  endBtn.disabled = true;
  windowStateEl.textContent = "closed";
  windowStateEl.classList.remove("armed");

  for (const mode of modes) {
    const start = marks.get(mode.id);
    const row = resultsEl.rows[modes.indexOf(mode)];
    if (!row) continue;
    if (start === undefined) continue;
    const now = await mode.progress();
    if (now === null) continue;
    const audio = now - start;
    const ratio = wall > 0 ? audio / wall : 0;
    // A confounded or degraded run must not render as pass/fail. The first
    // iPhone run reported "survived" off a sender that had certainly stopped;
    // an honest "inconclusive" is the only safe output when the setup cannot
    // support a verdict.
    const unsound = mode.id === "B" && (rtcConfounded || rtcDegradedMetric);
    const v = unsound
      ? { text: "inconclusive — setup unsound", cls: "v-warn" }
      : verdict(ratio);
    const cells = row.cells;
    if (cells[1]) cells[1].textContent = `${wall.toFixed(1)}s`;
    if (cells[2]) cells[2].textContent = `${audio.toFixed(1)}s`;
    if (cells[3]) cells[3].textContent = `${(ratio * 100).toFixed(0)}%`;
    if (cells[4]) {
      cells[4].textContent = v.text;
      cells[4].className = `verdict ${v.cls}`;
    }
    log(`result ${mode.id}: wall ${wall.toFixed(1)}s audio ${audio.toFixed(1)}s → ${v.text}`);
  }
}

beginBtn.addEventListener("click", () => void beginWindow());
endBtn.addEventListener("click", () => void endWindow());

// ------------------------------------------------------------------- controls

function wireStart(buttonId: string, mode: Mode, start: () => void | Promise<void>): void {
  const button = document.getElementById(buttonId) as HTMLButtonElement;
  button.addEventListener("click", () => {
    button.disabled = true;
    // Applied inside the gesture: iOS only honours playback and audio-session
    // changes while a user activation is live.
    applyMediaSession();
    applyKeepalive();
    void (async () => {
      try {
        await start();
        mode.running = true;
        log(`${mode.id}: started`);
      } catch (e) {
        button.disabled = false;
        log(`${mode.id}: FAILED to start — ${String(e)}`);
      }
    })();
  });
}

wireStart("startA", modeA, () => play(elementAudio, "A"));
wireStart("startB", modeB, startWebrtc);
wireStart("startC", modeC, startWebAudio);

(document.getElementById("copyLog") as HTMLButtonElement).addEventListener("click", () => {
  void navigator.clipboard.writeText(logEl.textContent ?? "").then(
    () => log("log copied"),
    () => log("clipboard unavailable — select the text manually"),
  );
});
(document.getElementById("clearLog") as HTMLButtonElement).addEventListener("click", () => {
  logEl.textContent = "";
});

// Supplementary only — the verdict never depends on these firing, because on
// iOS they do not always.
for (const evt of ["visibilitychange", "pagehide", "pageshow", "freeze", "resume"]) {
  document.addEventListener(evt, () => log(`document: ${evt} (visibility=${document.visibilityState})`));
}

log(`ready — ${navigator.userAgent}`);
log(`tone generated: ${TONE_SECONDS}s @ ${SAMPLE_RATE}Hz`);
if (rtcFallbackContext) log("note: WebRTC fallback context active");
