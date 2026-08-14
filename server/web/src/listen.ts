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
import { nativeLanguageName, stringsFor, type ListenerStrings } from "./lib/listenerStrings";
import { soundIcon } from "./lib/soundIcon";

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
/// How often a phone that already knows its room re-asks whether the service
/// has started. The point of a printed QR is that it can be scanned before
/// anyone goes live, so the page has to notice on its own when the room opens
/// — a congregant who scanned at five to the hour should not have to know to
/// pull-to-refresh.
const ROOM_WATCH_MS = 5000;
/// How long to wait for the console to bind the caption channel before saying
/// it never will. Comfortably past a LAN handshake, short enough that a reader
/// isn't left staring at "connecting".
const CAPTION_WAIT_MS = 8000;

const codeEntry = document.getElementById("codeEntry") as HTMLInputElement;
const langSelect = document.getElementById("langSelect") as HTMLSelectElement;
const langNote = document.getElementById("langNote") as HTMLElement;
const captionsEl = document.getElementById("captions") as HTMLElement;
const soundToggle = document.getElementById("soundToggle") as HTMLButtonElement;
const soundIconEl = document.getElementById("soundIcon") as HTMLElement;
const soundLabel = document.getElementById("soundToggleLabel") as HTMLElement;
const liveNote = document.getElementById("liveNote") as HTMLElement;
const codeLabel = document.getElementById("codeLabel") as HTMLElement;
const langLabel = document.getElementById("langLabel") as HTMLElement;
const statusLabel = document.getElementById("statusLabel") as HTMLElement;
const joinNote = document.getElementById("joinNote") as HTMLElement;
const youListenEl = document.getElementById("youListen") as HTMLElement;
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

/// MARK: The page's language
///
/// Everything a congregant reads follows the language they picked to LISTEN in
/// — a page that asks for Estonian and then keeps explaining itself in English
/// is only half-translated, and the person who most needs this product is the
/// one who can't read the interface around it. So the UI language is the
/// picker's current value (the phone's own language until they touch it), and
/// every string is re-applied whenever that changes.
///
/// Nothing here is stored as rendered text: each surface keeps the *reason* it
/// says what it says (a status key, a note kind, a caption kind) so switching
/// language re-renders the current state rather than freezing the old words.
let strings: ListenerStrings = stringsFor(navigator.language);

type StatusKey = "notJoined" | "connecting" | "failed" | "left" | "badCode" | "notStarted";
let statusKey: StatusKey = "notJoined";

type LangNote =
  | { kind: "enterCode" }
  | { kind: "one"; name: string }
  | { kind: "many"; count: number }
  | { kind: "unreadable" }
  | { kind: "notOpen" };
let langNoteState: LangNote = { kind: "enterCode" };

type TallyKey = "connected" | "noAudio" | "reconnecting" | "lost";
let tallyKey: TallyKey = "connected";

type CaptionKey = "connecting" | "waiting" | "none";
/// null once real words have replaced the placeholder — re-localizing must not
/// wipe the sermon out from under a reader.
let captionKey: CaptionKey | null = null;

function setStatus(key: StatusKey): void {
  statusKey = key;
  statusEl.textContent = {
    notJoined: strings.statusNotJoined,
    connecting: strings.statusConnecting,
    failed: strings.statusFailed,
    left: strings.statusLeft,
    badCode: strings.statusBadCode,
    notStarted: strings.statusNotStarted,
  }[key];
}

/// WebRTC's own vocabulary, reduced to the three things a congregant can act
/// on. "new"/"connected" are still on the way to the live panel, so they read
/// as connecting rather than as states of their own.
function setStatusFromConnection(state: RTCPeerConnectionState): void {
  setStatus(state === "failed" || state === "closed" ? "failed" : "connecting");
}

function setLangNote(note: LangNote): void {
  langNoteState = note;
  langNote.textContent =
    note.kind === "one"
      ? strings.langNoteOne(note.name)
      : note.kind === "many"
        ? strings.langNoteMany(note.count)
        : note.kind === "unreadable"
          ? strings.langNoteUnreadable
          : note.kind === "notOpen"
            ? strings.langNoteNotOpen
            : strings.langNoteEnterCode;
}

/// Re-typesets the whole page in `code`'s language. Cheap and idempotent, so it
/// can run on every picker change.
function applyLanguage(code: string): void {
  strings = stringsFor(code);

  greetingEl.textContent = strings.greeting;
  const others = ["Welcome", "Tere tulemast", "Добро пожаловать"].filter(
    (g) => g !== strings.greeting,
  );
  greetingAltEl.textContent = others.join(" · ");

  codeLabel.textContent = strings.roomCodeLabel;
  langLabel.textContent = strings.languageLabel;
  joinBtn.textContent = strings.joinButton;
  joinNote.textContent = strings.joinNote;
  statusLabel.textContent = strings.statusLabel;
  codeEntry.setAttribute("aria-label", strings.roomCodeLabel);

  youListenEl.textContent = strings.youListen;
  leaveBtn.textContent = strings.leave;

  setStatus(statusKey);
  setLangNote(langNoteState);
  setTally(tallyKey);
  setSound(soundOn);
  if (captionKey) setCaptionPlaceholder(captionKey);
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
///
/// Unmuted for the length of the call even though the page joins silent: the
/// privilege iOS grants is the one it was asked for, and asking while muted
/// would be asking for less than the element later needs. The source is two
/// seconds of digital silence, so nothing can be heard either way — and `muted`
/// is put straight back before the tap returns.
function unlockPlayback(): void {
  player.muted = false;
  player.play().then(
    () => log("player: unlocked by tap"),
    (e: unknown) => log(`player: unlock REJECTED — ${String(e)}`),
  );
  player.muted = !soundOn;
}

let receiver: RTCPeerConnection | null = null;
let mark: number | null = null;
let wallStart: number | null = null;
let stallTimer: number | null = null;
let lastProgressS: number | null = null;

/// The listening tally: same rule as the console — the word is always there,
/// colour never carries the meaning alone. The word is also in the listener's
/// own language, which is the whole point of the surface.
function setTally(key: TallyKey): void {
  tallyKey = key;
  const cls = key === "connected" ? "" : key === "lost" ? " danger" : " warn";
  liveTally.className = `tally${cls}`;
  liveTally.textContent = {
    connected: strings.tallyConnected,
    noAudio: strings.tallyNoAudio,
    reconnecting: strings.tallyReconnecting,
    lost: strings.tallyLost,
  }[key];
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
        setTally(seconds - lastProgressS < 1.5 ? "noAudio" : "connected");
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
  // Written the way its own speakers write it — "Eesti keel", not "Estonian".
  // Someone who reads no English still recognizes their language here.
  liveLang.textContent = selectedLanguageName();
  liveRoom.textContent = room ? `ROOM ${room}` : "";
  setCaptionPlaceholder("connecting");
  startStallWatch();
}

function showJoin(): void {
  stopStallWatch();
  livePanel.hidden = true;
  joinPanel.hidden = false;
  joinBtn.disabled = false;
  // A fresh join starts silent, exactly like the first one: the reason sound
  // is off by default is that a phone must never announce itself in a quiet
  // room, and that is no less true the second time.
  setSound(false);
}

/// The chosen language, named as its own speakers write it. Falls back to the
/// console's English name for anything this build has no native name for.
function selectedLanguageName(): string {
  const option = langSelect.selectedOptions[0];
  const fallback = option?.dataset["englishName"] ?? option?.textContent ?? langSelect.value;
  return nativeLanguageName(langSelect.value, fallback);
}
/// Set only once a live track is actually attached to the element. Receiver
/// stats keep climbing whether or not anything is being rendered, so without
/// this a run where nothing was audible still reported "survived".
let trackAttached = false;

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
function fillLanguages(list: Language[], note: LangNote): void {
  const chosen = langSelect.value;
  langSelect.replaceChildren(...list.map((l) => el("option", l.code, l.name)));
  const phone = list.find((l) =>
    navigator.language.toLowerCase().startsWith(l.code.toLowerCase()),
  );
  const keep = list.some((l) => l.code === chosen) ? chosen : (phone?.code ?? list[0]?.code);
  if (keep) langSelect.value = keep;
  setLangNote(note);
  // The picker's own selection is what the page speaks, so refilling it can
  // change the language the page is written in.
  applyLanguage(langSelect.value);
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
  let unreadable = false;
  try {
    feeds = await signal.roomFeeds(room);
  } catch (e) {
    unreadable = true;
    log(`languages: could not read room ${room} — ${String(e)}`);
  }
  // Discarded if the code changed while this was in flight.
  if (normalizeRoomCode(codeEntry.value) !== room) return;
  if (!feeds) {
    offeredRoom = null;
    // Two different silences, and a congregant can act on exactly one of them.
    // A room nobody has published to is a service that has not started —
    // ordinary five minutes before the hour, and the printed QR's normal
    // state. A lookup that FAILED is our problem, not theirs.
    fillLanguages(LISTEN_LANGUAGES, unreadable ? { kind: "unreadable" } : { kind: "notOpen" });
    if (!unreadable) watchForRoom(room);
    return;
  }
  offeredRoom = room;
  stopRoomWatch();
  fillLanguages(
    feeds.map((f) => ({ code: f.code, name: f.name })),
    feeds.length === 1
      ? { kind: "one", name: nativeLanguageName(feeds[0]!.code, feeds[0]!.name) }
      : { kind: "many", count: feeds.length },
  );
  log(`languages: room ${room} offers ${feeds.map((f) => f.code).join(", ")}`);
}

/// A room that isn't open yet is re-checked on a slow timer until it is. This
/// is what makes a printed, permanent QR usable: someone scans it before the
/// service, sets the phone down, and the page fills in its languages by itself
/// the moment the sound desk goes live.
let roomWatchTimer: number | null = null;
function watchForRoom(room: string): void {
  stopRoomWatch();
  roomWatchTimer = window.setInterval(() => {
    if (normalizeRoomCode(codeEntry.value) !== room || !livePanel.hidden) {
      stopRoomWatch();
      return;
    }
    // A phone face-down in a pocket is not waiting to be told the service
    // started; polling it would be an unauthenticated request a minute, all
    // week, from every phone that ever scanned the sign.
    if (document.visibilityState !== "visible") return;
    void refreshLanguages(room);
  }, ROOM_WATCH_MS);
}

function stopRoomWatch(): void {
  if (roomWatchTimer !== null) {
    clearInterval(roomWatchTimer);
    roomWatchTimer = null;
  }
}

/// Caption nodes by line id, so an open phrase grows in place instead of the
/// pane being rebuilt under the reader's eyes every second.
const captionNodes = new Map<number, HTMLElement>();

function setCaptionPlaceholder(key: CaptionKey): void {
  captionKey = key;
  const text = {
    connecting: strings.capConnecting,
    waiting: strings.capWaiting,
    none: strings.capNone,
  }[key];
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
    setCaptionPlaceholder("waiting");
    return;
  }
  if (captionNodes.has(-1)) {
    captionNodes.clear();
    captionsEl.replaceChildren();
  }
  // Real words are on screen now, so a later language change must re-typeset
  // the chrome and leave the sermon alone.
  captionKey = null;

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
///
/// STARTS OFF, and every re-join starts off again. A congregant joins in the
/// middle of a service, in a room where everyone else is silent, often before
/// their earbuds are in — a page that begins playing out loud embarrasses them
/// in front of the whole church and interrupts the thing they came for. Sound
/// is one deliberate tap away, and the words are already readable without it.
let soundOn = false;
function setSound(on: boolean): void {
  soundOn = on;
  player.muted = !on;
  soundLabel.textContent = on ? strings.soundTurnOff : strings.soundTurnOn;
  soundToggle.className = on ? "sound-toggle" : "sound-toggle muted";
  soundToggle.setAttribute("aria-pressed", on ? "true" : "false");
  soundIconEl.replaceChildren(soundIcon(on));
  liveNote.textContent = on ? strings.noteSoundOn : strings.noteSoundOff;
}
soundToggle.addEventListener("click", () => {
  setSound(!soundOn);
  log(`sound ${soundOn ? "on" : "off"}`);
  // Belt and braces on iOS: this is a real user gesture, so if anything ever
  // cost the element its playback privilege, turning sound on is the moment to
  // take it back. A rejection here is only logged — the element is usually
  // already playing and this call is a no-op.
  if (soundOn) {
    player.play().then(
      () => {},
      (e: unknown) => log(`player: play() on unmute REJECTED — ${String(e)}`),
    );
  }
});

/// Until a code is typed there is no room to ask, so the full list stands in.
fillLanguages(LISTEN_LANGUAGES, { kind: "enterCode" });
setSound(false);

// Choosing a language chooses the language of the page around it.
langSelect.addEventListener("change", () => applyLanguage(langSelect.value));

codeEntry.addEventListener("input", () => {
  const room = normalizeRoomCode(codeEntry.value);
  if (room) void refreshLanguages(room);
});

// Prefill from the join URL the console shows, so scanning or tapping the link
// is a one-tap join.
const params = new URLSearchParams(location.search);
const fromUrl = params.get("room");
if (fromUrl) codeEntry.value = fromUrl.toUpperCase();
const langFromUrl = params.get("lang");
if (langFromUrl && LISTEN_LANGUAGES.some((l) => l.code === langFromUrl)) {
  langSelect.value = langFromUrl;
  applyLanguage(langFromUrl);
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

/// Options are labelled in the language's OWN script and spelling, because the
/// person hunting for their language in this list is by definition the person
/// who may not read the one the list is written in. The console's English name
/// is kept on the node for anywhere a fallback is needed.
function el(tag: "option", value: string, label: string): HTMLOptionElement {
  const node = document.createElement(tag);
  node.value = value;
  node.textContent = nativeLanguageName(value, label);
  node.dataset["englishName"] = label;
  return node;
}

async function join(): Promise<void> {
  const room = normalizeRoomCode(codeEntry.value);
  if (!room) {
    setStatus("badCode");
    return;
  }
  joinBtn.disabled = true;
  setStatus("connecting");
  stopRoomWatch();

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
    setStatusFromConnection(pc.connectionState);
    if (pc.connectionState === "connected") {
      beginBtn.disabled = false;
      setTally("connected");
      showListening();
    }
    // "disconnected" is often transient in WebRTC — warn, don't evict; a
    // recovery flips the tally back via the connected branch.
    if (pc.connectionState === "disconnected" && !livePanel.hidden) {
      setTally("reconnecting");
    }
    if ((pc.connectionState === "failed" || pc.connectionState === "closed") && !livePanel.hidden) {
      setTally("lost");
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
    setCaptionPlaceholder("waiting");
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
    if (captionChannel.readyState !== "open") setCaptionPlaceholder("none");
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
  // Nobody answered. With a permanent printed code this is the ordinary case —
  // the sign is on the wall all week and the console is only live on Sunday —
  // so it gets its own type rather than reading as a fault, and the room is
  // watched from here so the page notices by itself when the desk goes live.
  watchForRoom(room);
  throw new NobodyAnswered();
}

class NobodyAnswered extends Error {
  constructor() {
    super("nobody answered — is the console broadcasting this code?");
    this.name = "NobodyAnswered";
  }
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
    setStatus(e instanceof NobodyAnswered ? "notStarted" : "failed");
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
  // so a later re-join plays without a fresh unlock dance. Unmuted for the
  // length of the call, for the same reason as unlockPlayback — the privilege
  // granted is the one that was asked for, and the source is silence.
  player.srcObject = null;
  player.src = silenceUrl(2);
  player.loop = true;
  player.muted = false;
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
    statusEl.textContent = "window open — lock the phone now";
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
    statusEl.textContent = "window closed";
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
