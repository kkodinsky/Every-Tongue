/// Phone side of listener streaming, and the definitive test of the one
/// question the background-audio spike could not answer: does WebRTC audio keep
/// playing when an iPhone locks?
///
/// The spike's same-page loopback was confounded because iOS Safari has no
/// HTMLMediaElement.captureStream, so its sender fell back to a Web Audio
/// source that suspended alongside the receiver. Here the sender is a different
/// machine, so a stall can only mean the receiver stopped.
///
/// Playback is a media element and NOTHING ELSE. The 2026-08-02 iPhone run
/// showed an AudioContext is interrupted within seconds of locking, so volume,
/// mixing, and metering on this page must all use the element — routing
/// listener audio through a Web Audio graph would guarantee the failure this
/// page exists to rule out.
import "./listener.css";
import { rtcProgress } from "./lib/rtcProgress";
import { silenceUrl } from "./lib/toneWav";
import {
  iceGathered,
  normalizeRoomCode,
  generatePeerId,
  SignalClient,
  SignalError,
  type RoomFeed,
} from "./lib/signaling";
import { AZURE_TARGETS } from "./lib/azureLanguages";
import { GEMINI_TARGETS } from "./lib/geminiLive";
import { OUTPUT_LANGUAGES, type Language } from "./lib/languages";
import { CAPTION_CHANNEL } from "./channel/listenerBroadcast";
import type { CaptionLine } from "./lib/captionBuffer";

/// FALLBACK ONLY. The picker is normally filled from the room itself — the
/// console publishes what it is actually broadcasting and the phone offers
/// exactly that, because a list of everything the build knows promises
/// languages nobody in the building is speaking. Asking for one of those is not
/// refused (that would be silence): the console falls back to its first feed,
/// so the congregant gets a sermon in the wrong language and no explanation.
///
/// This union is what remains when the room cannot be read — an older console
/// that publishes nothing, or a signalling store that is down. Offering
/// everything is the strictly-worse behaviour this page used to have, which
/// beats offering nothing.
const LISTEN_LANGUAGES: Language[] = (() => {
  const seen = new Map<string, Language>();
  for (const l of [...OUTPUT_LANGUAGES, ...AZURE_TARGETS, ...GEMINI_TARGETS]) {
    if (!seen.has(l.code)) seen.set(l.code, { code: l.code, name: l.name });
  }
  return [...seen.values()];
})();

const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];
const ANSWER_POLL_MS = 700;
const ANSWER_TIMEOUT_MS = 25000;
/// How long to wait for the console to bind the caption channel before saying
/// it never will. Comfortably past a LAN handshake, short enough that a reader
/// isn't left staring at "connecting".
const CAPTION_WAIT_MS = 8000;

const codeEntry = document.getElementById("codeEntry") as HTMLInputElement;
const langSelect = document.getElementById("langSelect") as HTMLSelectElement;
const langNote = document.getElementById("langNote") as HTMLElement;
const captionsEl = document.getElementById("captions") as HTMLElement;
const soundToggle = document.getElementById("soundToggle") as HTMLButtonElement;
const liveNote = document.getElementById("liveNote") as HTMLElement;
const joinBtn = document.getElementById("join") as HTMLButtonElement;
const statusEl = document.getElementById("status") as HTMLElement;
const beginBtn = document.getElementById("beginWindow") as HTMLButtonElement;
const endBtn = document.getElementById("endWindow") as HTMLButtonElement;
const verdictEl = document.getElementById("verdict") as HTMLElement;
const wallEl = document.getElementById("wall") as HTMLElement;
const audioEl = document.getElementById("audio") as HTMLElement;
const ratioEl = document.getElementById("ratio") as HTMLElement;
const logEl = document.getElementById("log") as HTMLDivElement;
const joinPanel = document.getElementById("joinPanel") as HTMLElement;
const livePanel = document.getElementById("livePanel") as HTMLElement;
const liveTally = document.getElementById("liveTally") as HTMLElement;
const liveLang = document.getElementById("liveLang") as HTMLElement;
const liveRoom = document.getElementById("liveRoom") as HTMLElement;
const greetingEl = document.getElementById("greeting") as HTMLElement;
const greetingAltEl = document.getElementById("greetingAlt") as HTMLElement;
const leaveBtn = document.getElementById("leave") as HTMLButtonElement;

const startedAt = performance.now();
function log(message: string): void {
  const at = ((performance.now() - startedAt) / 1000).toFixed(2).padStart(7, " ");
  logEl.textContent += `${at}s  ${message}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function setStatus(text: string): void {
  statusEl.textContent = text;
}

const signal = new SignalClient();

/// Starts on looping silence rather than empty. iOS only honours play() inside
/// a live user gesture, and the incoming track does not exist until ICE
/// gathering, the offer POST, and the answer poll have all finished — many
/// seconds after the tap that began the join. Playing silence during the tap
/// unlocks the element; once unlocked it keeps the privilege, so swapping in
/// the live stream later plays without a fresh gesture.
const player = document.createElement("audio");
player.src = silenceUrl(2);
player.loop = true;
player.autoplay = true;
document.body.appendChild(player);
for (const evt of ["play", "playing", "pause", "waiting", "stalled", "suspend", "error"]) {
  player.addEventListener(evt, () => log(`player: ${evt}`));
}

/// MUST be called synchronously from the tap handler — anything awaited first
/// spends the user activation.
function unlockPlayback(): void {
  player.play().then(
    () => log("player: unlocked by tap"),
    (e: unknown) => log(`player: unlock REJECTED — ${String(e)}`),
  );
}

let receiver: RTCPeerConnection | null = null;
let mark: number | null = null;
let wallStart: number | null = null;
let stallTimer: number | null = null;
let lastProgressS: number | null = null;

/// The listening tally: same rule as the console — the word is always there,
/// colour never carries the meaning alone.
function setTally(cls: "live" | "warn" | "danger", word: string): void {
  liveTally.className = cls === "live" ? "tally" : `tally ${cls}`;
  liveTally.textContent = word;
}

/// Silence on the listener page must be as loud as on the console: poll the
/// receiver's own sample counter (PLC subtracted, so a stalled stream cannot
/// read as healthy) and say so when nothing is arriving.
function startStallWatch(): void {
  stopStallWatch();
  stallTimer = window.setInterval(() => {
    void (async () => {
      if (!receiver) return;
      const { seconds, degraded } = await rtcProgress(receiver, player);
      // No counter on this browser — the tally stays on the connection state
      // rather than inventing a health it can't measure.
      if (degraded) return;
      if (lastProgressS !== null) {
        if (seconds - lastProgressS < 1.5) setTally("warn", "No audio");
        else setTally("live", "Connected");
      }
      lastProgressS = seconds;
    })();
  }, 3000);
}

function stopStallWatch(): void {
  if (stallTimer !== null) {
    clearInterval(stallTimer);
    stallTimer = null;
  }
  lastProgressS = null;
}

function showListening(): void {
  joinPanel.hidden = true;
  livePanel.hidden = false;
  const room = normalizeRoomCode(codeEntry.value);
  // Language and room are separate registers: the language is what the
  // congregant chose (large, spoken-word serif); the room is telemetry.
  //
  // Read off the chosen option, not looked up in a table: the picker is filled
  // from the room now, so the console's own name for a feed is the one the
  // congregant just read and picked.
  liveLang.textContent = langSelect.selectedOptions[0]?.textContent ?? langSelect.value;
  liveRoom.textContent = room ? `ROOM ${room}` : "";
  setCaptionPlaceholder("Connecting the words…");
  startStallWatch();
}

function showJoin(): void {
  stopStallWatch();
  livePanel.hidden = true;
  joinPanel.hidden = false;
  joinBtn.disabled = false;
  // A fresh join starts audible, whatever the last one ended as.
  setSound(true);
}
/// Set only once a live track is actually attached to the element. Receiver
/// stats keep climbing whether or not anything is being rendered, so without
/// this a run where nothing was audible still reported "survived".
let trackAttached = false;

// The phone's own language is the best first guess at what its owner wants.
const preferred = LISTEN_LANGUAGES.find((l) =>
  navigator.language.toLowerCase().startsWith(l.code.toLowerCase()),
);

/// The room whose languages are currently in the picker, so re-typing the same
/// code doesn't re-fetch, and a reply that arrives after the code changed is
/// discarded rather than overwriting a newer list.
let offeredRoom: string | null = null;

/// Languages are named, never coded — "Estonian", never "et-EE". A congregant
/// should not have to know a language tag to hear a sermon.
///
/// An existing choice is kept when the new list still carries it: the picker is
/// refilled while someone is looking at it, and having their selection jump as
/// they typed the last character of the code would be its own bug.
function fillLanguages(list: Language[], note: string): void {
  const chosen = langSelect.value;
  langSelect.replaceChildren(...list.map((l) => el("option", l.code, l.name)));
  const phone = list.find((l) =>
    navigator.language.toLowerCase().startsWith(l.code.toLowerCase()),
  );
  const keep = list.some((l) => l.code === chosen) ? chosen : (phone?.code ?? list[0]?.code);
  if (keep) langSelect.value = keep;
  langNote.textContent = note;
}

/// Ask the room what it is broadcasting and offer exactly that.
///
/// Failure is never fatal here: an older console publishes nothing and a
/// signalling store can be down, and in both cases offering every language the
/// build knows is how this page has always behaved. Losing the picker entirely
/// because a lookup failed would be a worse trade than an over-long list.
async function refreshLanguages(room: string): Promise<void> {
  if (room === offeredRoom) return;
  let feeds: RoomFeed[] | null = null;
  try {
    feeds = await signal.roomFeeds(room);
  } catch (e) {
    log(`languages: could not read room ${room} — ${String(e)}`);
  }
  // Discarded if the code changed while this was in flight.
  if (normalizeRoomCode(codeEntry.value) !== room) return;
  if (!feeds) {
    offeredRoom = null;
    fillLanguages(LISTEN_LANGUAGES, "Couldn't read this room — showing every language.");
    return;
  }
  offeredRoom = room;
  fillLanguages(
    feeds.map((f) => ({ code: f.code, name: f.name })),
    feeds.length === 1
      ? `This service is in ${feeds[0]!.name}.`
      : `This service is in ${feeds.length} languages.`,
  );
  log(`languages: room ${room} offers ${feeds.map((f) => f.code).join(", ")}`);
}

/// Caption nodes by line id, so an open phrase grows in place instead of the
/// pane being rebuilt under the reader's eyes every second.
const captionNodes = new Map<number, HTMLElement>();

function setCaptionPlaceholder(text: string): void {
  const existing = captionNodes.get(-1);
  if (existing) {
    if (existing.textContent !== text) existing.textContent = text;
    return;
  }
  captionNodes.clear();
  const placeholder = el2("div", "placeholder", text);
  captionNodes.set(-1, placeholder);
  captionsEl.replaceChildren(placeholder);
}

/// Renders what the console sent. Same line grammar as the console's own pane:
/// finished sentences settle, the phrase still arriving stays open.
///
/// Every failure is contained — a malformed payload leaves the last good text
/// on screen. A reader with no earbuds has nothing else, so the pane must not
/// be able to blank itself.
function applyCaptions(data: unknown): void {
  let lines: CaptionLine[];
  try {
    const parsed = JSON.parse(String(data)) as { lines?: unknown };
    if (!Array.isArray(parsed.lines)) return;
    lines = parsed.lines.flatMap((entry) => {
      const e = entry as Record<string, unknown>;
      return typeof e["id"] === "number" && typeof e["text"] === "string"
        ? [{ id: e["id"], text: e["text"], isFinal: e["isFinal"] === true }]
        : [];
    });
  } catch {
    return;
  }

  if (lines.length === 0) {
    setCaptionPlaceholder("Waiting for the first words…");
    return;
  }
  if (captionNodes.has(-1)) {
    captionNodes.clear();
    captionsEl.replaceChildren();
  }

  // Only follow the words when the reader is already at the bottom; yanking the
  // pane down while they are re-reading a line above would be its own bug.
  const nearBottom =
    captionsEl.scrollHeight - captionsEl.scrollTop - captionsEl.clientHeight < 48;
  const seen = new Set<number>();
  for (const line of lines) {
    seen.add(line.id);
    let node = captionNodes.get(line.id);
    if (!node) {
      node = el2("div", "", line.text);
      captionNodes.set(line.id, node);
      captionsEl.append(node);
    }
    if (node.textContent !== line.text) node.textContent = line.text;
    node.className = line.isFinal ? "final" : "open";
  }
  for (const [id, node] of captionNodes) {
    if (!seen.has(id)) {
      node.remove();
      captionNodes.delete(id);
    }
  }
  if (nearBottom) captionsEl.scrollTop = captionsEl.scrollHeight;
}

/// Sound off is MUTE, never pause. The element keeps decoding, so the receiver's
/// sample counter keeps climbing and the stall watch keeps telling the truth —
/// pausing would read as a dead stream within three seconds. It also means
/// turning sound back on is instant and needs no fresh user gesture.
let soundOn = true;
function setSound(on: boolean): void {
  soundOn = on;
  player.muted = !on;
  soundToggle.textContent = on ? "Turn sound off" : "Turn sound on";
  soundToggle.className = on ? "sound-toggle" : "sound-toggle muted";
  liveNote.textContent = on
    ? "You can lock your phone or put it in your pocket — the audio keeps playing."
    : "Sound is off — the words below keep coming. Keep this screen open to read along.";
  log(`sound ${on ? "on" : "off"}`);
}
soundToggle.addEventListener("click", () => setSound(!soundOn));

/// Until a code is typed there is no room to ask, so the full list stands in.
fillLanguages(LISTEN_LANGUAGES, "Enter the code above to see this service's languages.");

codeEntry.addEventListener("input", () => {
  const room = normalizeRoomCode(codeEntry.value);
  if (room) void refreshLanguages(room);
});

// The greeting speaks the phone's language first; the other scripts step
// down to the alt line. A greeting is the one place the page talks — it
// should talk to *this* person.
const GREETINGS: Record<string, string> = {
  en: "Welcome",
  et: "Tere tulemast",
  ru: "Добро пожаловать",
  es: "Bienvenido",
  pt: "Bem-vindo",
  fr: "Bienvenue",
  de: "Willkommen",
  it: "Benvenuto",
  zh: "欢迎",
  ja: "ようこそ",
  ko: "환영합니다",
  hi: "स्वागत है",
  id: "Selamat datang",
  vi: "Chào mừng",
};
const greetLang = preferred?.code ?? "en";
if (greetingEl && greetingAltEl && GREETINGS[greetLang] && greetLang !== "en") {
  greetingEl.textContent = GREETINGS[greetLang];
  const others = ["Welcome", "Tere tulemast", "Добро пожаловать"].filter(
    (g) => g !== GREETINGS[greetLang],
  );
  greetingAltEl.textContent = others.join(" · ");
}

// Prefill from the join URL the console shows, so scanning or tapping the link
// is a one-tap join.
const params = new URLSearchParams(location.search);
const fromUrl = params.get("room");
if (fromUrl) codeEntry.value = fromUrl.toUpperCase();
const langFromUrl = params.get("lang");
if (langFromUrl && LISTEN_LANGUAGES.some((l) => l.code === langFromUrl)) {
  langSelect.value = langFromUrl;
}
// A scanned QR carries the code, so the room can be asked immediately — the
// congregant sees this service's languages without typing anything. Runs after
// the `lang` prefill above so fillLanguages can preserve that choice when the
// room actually offers it.
const roomFromUrl = fromUrl ? normalizeRoomCode(fromUrl) : null;
if (roomFromUrl) void refreshLanguages(roomFromUrl);

function el2(tag: "div", className: string, text: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  return node;
}

function el(tag: "option", value: string, label: string): HTMLOptionElement {
  const node = document.createElement(tag);
  node.value = value;
  node.textContent = label;
  return node;
}

async function join(): Promise<void> {
  const room = normalizeRoomCode(codeEntry.value);
  if (!room) {
    setStatus("that code is not valid");
    return;
  }
  joinBtn.disabled = true;
  setStatus("connecting");

  const peer = generatePeerId();
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  receiver = pc;
  pc.ontrack = (e) => {
    // e.streams is EMPTY when the sender called addTrack without a stream — the
    // track still arrives and decodes, so stats look perfectly healthy while
    // nothing is ever attached to the element. Silent audio and a green
    // measurement: the worst possible failure, and it cost a full test run.
    // Rebuild a stream from the bare track rather than bailing out.
    const stream = e.streams[0] ?? new MediaStream([e.track]);
    log(`track received (${e.streams.length} stream(s), kind=${e.track.kind})`);
    // Swap the silence placeholder for the live stream. src must go first —
    // an element holding both plays the src and ignores srcObject.
    player.loop = false;
    player.removeAttribute("src");
    player.srcObject = stream;
    trackAttached = true;
    // A rejection here is logged rather than swallowed: silent audio with no
    // error is indistinguishable from a suspension in the results.
    player.play().then(
      () => log("player: play() resolved"),
      (err: unknown) => log(`player: play() REJECTED — ${String(err)}`),
    );
  };
  pc.onconnectionstatechange = () => {
    log(`connection ${pc.connectionState}`);
    setStatus(pc.connectionState);
    if (pc.connectionState === "connected") {
      beginBtn.disabled = false;
      setTally("live", "Connected");
      showListening();
    }
    // "disconnected" is often transient in WebRTC — warn, don't evict; a
    // recovery flips the tally back via the connected branch.
    if (pc.connectionState === "disconnected" && !livePanel.hidden) {
      setTally("warn", "Reconnecting");
    }
    if ((pc.connectionState === "failed" || pc.connectionState === "closed") && !livePanel.hidden) {
      setTally("danger", "Lost signal");
      window.setTimeout(() => {
        if (!livePanel.hidden) showJoin();
      }, 4000);
    }
    // Only STUN is configured — no TURN, because a relay would put media on a
    // paid server and defeat the design. So "failed" almost always means the
    // two devices could not reach each other directly.
    if (pc.connectionState === "failed") {
      log("FAILED — are the phone and laptop on the same wifi? (cellular or a");
      log("guest network with client isolation will block the direct connection)");
    }
  };
  pc.oniceconnectionstatechange = () => log(`ice ${pc.iceConnectionState}`);

  // recvonly: the phone is a listener and must never be asked for microphone
  // permission. A congregant should not see a mic prompt to hear a sermon.
  pc.addTransceiver("audio", { direction: "recvonly" });

  // Opened HERE, before the offer, and by this side: an answerer cannot add a
  // data section the offer did not carry, so a console-created channel would
  // never be negotiated at all. An older console simply never binds it, and
  // the pane stays on its "not available" line.
  const captionChannel = pc.createDataChannel(CAPTION_CHANNEL);
  captionChannel.onopen = () => {
    log("captions: channel open");
    setCaptionPlaceholder("Waiting for the first words…");
  };
  captionChannel.onmessage = (event) => applyCaptions(event.data);

  // Coming back from a locked screen or another app: ask to be caught up. The
  // console skips sending while the text is unchanged, and that skip assumes
  // delivery — so anything missed while this page was backgrounded would sit
  // stale until the next time somebody spoke. Only this side knows it went away.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (captionChannel.readyState !== "open") return;
    try {
      captionChannel.send(JSON.stringify({ resync: true }));
      log("captions: asked for a resync after coming back");
    } catch (e) {
      // Nothing to recover: the next spoken words push fresh text anyway.
      log(`captions: resync request failed — ${String(e)}`);
    }
  });
  // An older console never binds the channel. Say so rather than leaving
  // "Connecting the words…" up forever — a reader with no earbuds needs to know
  // the words are not coming, not wait for them.
  window.setTimeout(() => {
    if (captionChannel.readyState !== "open") {
      setCaptionPlaceholder("This service isn't sending the words — audio only.");
    }
  }, CAPTION_WAIT_MS);

  await pc.setLocalDescription(await pc.createOffer());
  await iceGathered(pc);
  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw new Error("no local description");

  const language = langSelect.value;
  await signal.sendOffer(room, peer, sdp, language);
  log(`offer sent to room ${room} (${language})`);

  const deadline = Date.now() + ANSWER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const answer = await signal.pullAnswer(room, peer);
    if (answer) {
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      log("answer applied");
      return;
    }
    await new Promise((r) => setTimeout(r, ANSWER_POLL_MS));
  }
  throw new Error("nobody answered — is the console broadcasting this code?");
}

joinBtn.addEventListener("click", () => {
  // First, before anything awaits — this is the only moment iOS will grant it.
  unlockPlayback();
  void join().catch((e: unknown) => {
    joinBtn.disabled = false;
    const message =
      e instanceof SignalError && e.code === "not_configured"
        ? "server has no signalling store yet"
        : String(e);
    setStatus("failed");
    log(`join failed — ${message}`);
  });
});

codeEntry.addEventListener("keydown", (e) => {
  if (e.key === "Enter") joinBtn.click();
});

leaveBtn.addEventListener("click", () => {
  receiver?.close();
  receiver = null;
  trackAttached = false;
  beginBtn.disabled = true;
  endBtn.disabled = true;
  // Back to looping silence: the tap renews the element's playback privilege,
  // so a later re-join plays without a fresh unlock dance.
  player.srcObject = null;
  player.src = silenceUrl(2);
  player.loop = true;
  player.play().then(
    () => log("player: re-armed with silence"),
    (e: unknown) => log(`player: re-arm rejected — ${String(e)}`),
  );
  setStatus("left");
  log("left the room");
  showJoin();
});

beginBtn.addEventListener("click", () => {
  void (async () => {
    if (!receiver) return;
    const { seconds, degraded } = await rtcProgress(receiver, player);
    if (degraded) log("WARNING no sample counter — falling back to the element clock (unreliable)");
    mark = seconds;
    wallStart = Date.now();
    beginBtn.disabled = true;
    endBtn.disabled = false;
    setStatus("window open — lock the phone now");
    log("window OPEN");
  })();
});

endBtn.addEventListener("click", () => {
  void (async () => {
    if (!receiver || mark === null || wallStart === null) return;
    const wall = (Date.now() - wallStart) / 1000;
    const { seconds, degraded } = await rtcProgress(receiver, player);
    const audio = seconds - mark;
    const ratio = wall > 0 ? audio / wall : 0;

    wallEl.textContent = `${wall.toFixed(1)}s`;
    audioEl.textContent = `${audio.toFixed(1)}s`;
    ratioEl.textContent = `${(ratio * 100).toFixed(0)}%`;

    // Two ways a reading cannot support a verdict. Degraded: the element clock
    // advances whether or not packets arrive. Unattached: receiver stats climb
    // even when nothing was ever routed to the speaker, which is exactly how a
    // completely silent run once reported "survived".
    const result = !trackAttached
      ? { text: "inconclusive — no audio was attached", cls: "v-warn" }
      : degraded
      ? { text: "inconclusive — no sample counter", cls: "v-warn" }
      : ratio >= 0.9
        ? { text: "survived a locked screen", cls: "v-ok" }
        : ratio <= 0.1
          ? { text: "suspended when locked", cls: "v-bad" }
          : { text: "partial — audio stalled part of the time", cls: "v-warn" };
    verdictEl.textContent = result.text;
    verdictEl.className = `big-verdict ${result.cls}`;

    mark = null;
    wallStart = null;
    beginBtn.disabled = false;
    endBtn.disabled = true;
    setStatus("window closed");
    log(`result: wall ${wall.toFixed(1)}s audio ${audio.toFixed(1)}s → ${result.text}`);
  })();
});

(document.getElementById("copyLog") as HTMLButtonElement).addEventListener("click", () => {
  void navigator.clipboard.writeText(logEl.textContent ?? "").then(
    () => log("log copied"),
    () => log("clipboard unavailable — select the text manually"),
  );
});

// Supplementary only: the verdict never depends on these firing, because on iOS
// they do not always.
for (const evt of ["visibilitychange", "pagehide", "pageshow", "freeze", "resume"]) {
  document.addEventListener(evt, () => log(`document: ${evt} (visibility=${document.visibilityState})`));
}

log(`ready — ${navigator.userAgent}`);
