/// The remote surface: the console's instrument face on a device you can hold.
///
/// WHAT THIS IS FOR. The booth laptop is often also the slides machine, so the
/// one surface that answers "is the translation still working?" spends the
/// sermon behind ProPresenter — and this product's defining failure is silence
/// nobody notices. This page is that surface, on an iPad the operator can keep
/// beside the desk or carry: the same meter, the same feeds, the same words,
/// the same log, and the transport.
///
/// WHAT IT IS NOT. It is not a second console. The console owns the capture,
/// the engine sockets, the output routing and every listener's peer connection,
/// it cannot exist twice (api/signal.ts refuses a second claim on a room), and
/// a tablet has neither setSinkId nor multi-channel WebAudio. So this page
/// holds no state of its own about the service: it renders what the console
/// sends and asks the console to do things. The console decides.
///
/// It shows nothing it cannot attribute. Before the first word appears, the
/// console has proved it holds this device's pairing key — because an operator
/// glancing at a tablet has no way to tell a comforting lie about a dead
/// service from the truth (see lib/remoteAuth.ts).
import "./remote.css";
import { DBFS_FLOOR, faderLabel } from "./lib/audioMath";
import { holdInert, pointerHeld } from "./ui/dom";
import { GATE_FLOOR_MAX_DB, GATE_FLOOR_MIN_DB } from "./lib/noiseGate";
import { outputChannelOptions } from "./lib/outputChannels";
import { channelOptions } from "./channel/audioDevices";
import { GEMINI_TARGETS, geminiTargetName, isGeminiTarget } from "./lib/geminiLive";
import { tallyFor } from "./lib/consoleView";
import {
  parseConsoleMessage,
  REMOTE_CHANNEL,
  REMOTE_PROTOCOL_VERSION,
  STALE_MS,
  type RemoteCommand,
  type RemoteSnapshot,
} from "./lib/remoteProtocol";
import {
  generateNonce,
  pairingUrl,
  parsePairing,
  proofFor,
  sameProof,
  type Pairing,
} from "./lib/remoteAuth";
import { generatePeerId, iceGathered, rateLimitWaitMs, SignalClient } from "./lib/signaling";
import type { CaptionLine } from "./lib/captionBuffer";
import type { LogEntry } from "./ui/errorLog";

/// Public STUN only, as everywhere else in this project: a TURN relay would
/// put this on a paid server, and a booth where the laptop and the tablet
/// cannot reach each other directly is a diagnosis, not a cost.
const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];

/// Where the pairing is kept between visits. One console per device: a booth
/// has one desk, and a device that remembered several would have to ask which
/// one it meant every time it was picked up.
const PAIRING_KEY = "clt.remote.pairing";

const ANSWER_POLL_MS = 1000;
const ANSWER_TIMEOUT_MS = 20_000;
/// A throttle is "not now", never "no" — the same reading the listener page
/// takes of a 429, and for the same reason (see lib/signaling.rateLimitWaitMs).
const RATE_LIMIT_WAIT_MS = 3000;
const RATE_LIMIT_PATIENCE_MS = 60_000;

/// The console pushes a snapshot at least every SNAPSHOT_HEARTBEAT_MS even
/// when nothing has changed, so silence on this channel means the link, not a
/// quiet console. STALE_MS is the allowance; both live in remoteProtocol
/// because the relationship between them is the contract.

/// The reconnect ladder. First rung at zero, because the ordinary drop — a
/// tablet's radio sleeping, a wifi roam — wants the shortest possible hole;
/// then backing off for the case where the network is really gone. Same shape
/// as the listener page's, which climbs it for the same reasons.
const RECONNECT_LADDER_MS = [0, 1000, 2000, 4000, 8000, 15_000, 30_000];

const signal = new SignalClient();

// MARK: - Elements

function need<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`remote: #${id} is missing from remote.html`);
  return node as T;
}

const pairPanel = need("pairPanel");
const pairWhy = need("pairWhy");
const pairLink = need<HTMLInputElement>("pairLink");
const pairGo = need<HTMLButtonElement>("pairGo");
const pairError = need("pairError");
const surface = need("surface");
const band = need("band");
const tally = need("tally");
const elapsed = need("elapsed");
const consoleName = need("consoleName");
const linkState = need("link");
const bandError = need("bandError");
const armButton = need<HTMLButtonElement>("arm");
const holdButton = need<HTMLButtonElement>("hold");
const endButton = need<HTMLButtonElement>("end");
const captionFeed = need<HTMLSelectElement>("captionFeed");
const captionsEl = need("captions");
const inputLevel = need("inputLevel");
const vu = need<HTMLCanvasElement>("vu");
const ruler = need("ruler");
const gate = need<HTMLInputElement>("gate");
const gateReadout = need("gateReadout");
const inputDevice = need("inputDevice");
const inputWarning = need("inputWarning");
const bleedWarning = need("bleedWarning");
const feedsEl = need("feeds");
const startFeed = need<HTMLSelectElement>("startFeed");
const startFeedField = need("startFeedField");
const startFeedGo = need<HTMLButtonElement>("startFeedGo");
const outState = need("outState");
const outWord = need("outWord");
const outDetail = need("outDetail");
const volume = need<HTMLInputElement>("volume");
const volumeReadout = need("volumeReadout");
const volumeHeld = pointerHeld(volume);
/// A released volume not yet echoed by the desk (see the change handler).
let volumePending: { v: number; until: number } | null = null;
const VOLUME_PENDING_MS = 2_000;
const gateHeld = pointerHeld(gate);
/// A released gate floor not yet echoed by the desk, as for volume.
let gatePending: { v: number; until: number } | null = null;
const volumeRow = need("volumeRow");
const listenerBlock = need("listenerBlock");
const roomSummary = need("roomSummary");
const listenerCount = need("listenerCount");
const listenerCode = need("listenerCode");
const listenerExtra = need("listenerExtra");
const listenerSwitch = need<HTMLInputElement>("listenerSwitch");
const logEl = need("log");
const setupBlock = need("setupBlock");
const setupLiveNote = need("setupLiveNote");
const setupInput = need<HTMLSelectElement>("setupInput");
const setupInputChannel = need<HTMLSelectElement>("setupInputChannel");
const setupInputChannelField = need("setupInputChannelField");
const setupOutput = need<HTMLSelectElement>("setupOutput");
const setupFeeds = need("setupFeeds");
const setupAddLang = need<HTMLSelectElement>("setupAddLang");
const setupAdd = need<HTMLButtonElement>("setupAdd");
/// One row per feed the console lists, rebuilt when the count changes.
let setupFeedRows: {
  lang: HTMLSelectElement;
  out: HTMLSelectElement;
  remove: HTMLButtonElement;
  /// The language the row was last drawn with: Remove names it, so the
  /// console refuses a second tap that would land on the next feed.
  language: string;
}[] = [];
/// How many feeds the console listed in the last snapshot: an added feed is
/// named by the index one past the end.
let setupFeedCount = 0;
const setupChannels = need("setupChannels");
const setupRefresh = need<HTMLButtonElement>("setupRefresh");
const confirm = need("confirm");
const confirmTitle = need("confirmTitle");
const confirmBody = need("confirmBody");
const confirmYes = need<HTMLButtonElement>("confirmYes");
const confirmNo = need<HTMLButtonElement>("confirmNo");

// MARK: - Pairing

function storedPairing(): Pairing | null {
  try {
    const raw = localStorage.getItem(PAIRING_KEY);
    return raw === null ? null : parsePairing(raw);
  } catch {
    // Private browsing, or storage the page may not touch. A pairing carried
    // in the URL still works for this visit; it just is not remembered.
    return null;
  }
}

function rememberPairing(pairing: Pairing): void {
  try {
    localStorage.setItem(PAIRING_KEY, `r=${pairing.room}&k=${pairing.key}`);
  } catch {
    /* nothing is remembered; this session still works */
  }
}

function forgetPairing(): void {
  try {
    localStorage.removeItem(PAIRING_KEY);
  } catch {
    /* nothing to forget */
  }
}

/// The pairing this page is running on: whatever the QR just delivered, else
/// whatever was remembered.
///
/// The fragment is CONSUMED — read once, then wiped from the address bar with
/// replaceState. It carries a key that can end a service, and leaving it in
/// the URL would leave it in the tab's title, its history entry, and whatever
/// the operator's next screenshot happens to include.
function readPairing(): Pairing | null {
  const fromUrl = parsePairing(location.hash);
  if (fromUrl) {
    rememberPairing(fromUrl);
    history.replaceState(null, "", location.pathname + location.search);
    return fromUrl;
  }
  return storedPairing();
}

let pairing = readPairing();

pairGo.addEventListener("click", () => {
  const typed = pairLink.value.trim();
  // Accepts the whole link or just its fragment: an operator pasting from a
  // message app gets the URL, one reading it off the console's own manual line
  // may paste either.
  const parsed = parsePairing(typed.includes("#") ? typed.slice(typed.indexOf("#")) : typed);
  if (!parsed) {
    pairError.textContent = "That is not a pairing link. Copy the whole line under the code.";
    return;
  }
  pairError.textContent = "";
  pairLink.value = "";
  rememberPairing(parsed);
  pairing = parsed;
  showPairing(false);
  showAwaiting(true);
  setLink("connecting…", "warn");
  void connect();
});

function showPairing(visible: boolean, why?: string): void {
  pairPanel.hidden = !visible;
  surface.hidden = visible;
  if (why) pairWhy.textContent = why;
}

/// Whether this device has been told anything about the service yet.
///
/// Until it has, the band shows alone: it carries the console's name and the
/// state of the link, which is the whole of what is true so far. The blocks
/// below stay away because an empty instrument face reads as a console in
/// standby, and this device does not know that.
///
/// Hiding the WHOLE surface instead — which this did until it was tried with
/// the console unreachable — left a device that cannot reach its console
/// showing a blank black page, with the one sentence explaining why hidden
/// along with everything else.
function showAwaiting(awaiting: boolean): void {
  surface.classList.toggle("awaiting", awaiting);
}

// MARK: - The link

/// The console we are talking to, and the run that owns it. A drop can arrive
/// while an earlier attempt is still polling for its answer, and the loser must
/// not move the surface under the winner — the same epoch discipline the
/// listener page and the console's own channels keep.
let pc: RTCPeerConnection | null = null;
let channel: RTCDataChannel | null = null;
let run = 0;
let authenticated = false;
let reconnectAttempt = 0;
let reconnectTimer: number | null = null;
let lastMessageMs = 0;
let commandId = 0;
/// Commands still waiting for their ack, so a refusal can be shown against the
/// control that caused it rather than as a floating sentence.
const pending = new Map<number, RemoteCommand>();

function setLink(text: string, cls: string): void {
  linkState.textContent = text;
  linkState.className = `link-state ${cls}`;
}

function teardown(): void {
  channel = null;
  try {
    pc?.close();
  } catch {
    /* already gone */
  }
  pc = null;
  authenticated = false;
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  const delay = RECONNECT_LADDER_MS[Math.min(reconnectAttempt, RECONNECT_LADDER_MS.length - 1)]!;
  reconnectAttempt++;
  setLink(reconnectAttempt === 1 ? "reconnecting…" : `reconnecting (${reconnectAttempt})`, "warn");
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
}

async function connect(): Promise<void> {
  if (!pairing) {
    showPairing(true);
    return;
  }
  const mine = ++run;
  teardown();
  setLink("connecting…", "warn");

  const peer = generatePeerId();
  const connection = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  pc = connection;

  // THIS side opens the channel, and it has to: an answerer cannot add a data
  // section the offer did not carry, so a console-created channel would never
  // be negotiated at all. The console waits for ours and challenges on it.
  const opened = connection.createDataChannel(REMOTE_CHANNEL);
  channel = opened;
  opened.onmessage = (event) => {
    if (mine !== run) return;
    lastMessageMs = Date.now();
    onMessage(event.data);
  };
  opened.onclose = () => {
    if (mine !== run) return;
    scheduleReconnect();
  };

  connection.onconnectionstatechange = () => {
    if (mine !== run) return;
    const state = connection.connectionState;
    if (state === "failed" || state === "closed") scheduleReconnect();
    if (state === "disconnected") setLink("link lost", "warn");
  };

  // No media in either direction. This page is a screen and some buttons:
  // asking for a track would put a microphone prompt in front of an operator
  // holding a tablet, and offering one would send a second copy of the sermon
  // out of the booth laptop for nobody.
  //
  // Inside a try of its own: connect() is called with `void`, so anything this
  // throws would be an unhandled rejection with no retry behind it, and the band
  // would read "connecting…" for as long as anyone cared to watch it.
  let sdp: string;
  try {
    await connection.setLocalDescription(await connection.createOffer());
    await iceGathered(connection);
    const local = connection.localDescription?.sdp;
    if (!local) throw new Error("no local description");
    sdp = local;
  } catch (e) {
    if (mine !== run) return;
    setLink("could not start a connection", "bad");
    console.warn(`[remote] offer failed: ${String(e)}`);
    scheduleReconnect();
    return;
  }

  let throttledMs = 0;
  async function waitOutThrottle(e: unknown): Promise<number> {
    const wait = rateLimitWaitMs(e, RATE_LIMIT_WAIT_MS);
    if (wait === null || throttledMs + wait > RATE_LIMIT_PATIENCE_MS) throw e;
    throttledMs += wait;
    await new Promise((r) => setTimeout(r, wait));
    return wait;
  }

  try {
    for (;;) {
      if (mine !== run) return;
      try {
        await signal.sendRemoteOffer(pairing.room, peer, sdp);
        break;
      } catch (e) {
        await waitOutThrottle(e);
      }
    }
    let deadline = Date.now() + ANSWER_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (mine !== run) return;
      let answer: string | null;
      try {
        answer = await signal.pullAnswer(pairing.room, peer);
      } catch (e) {
        deadline += await waitOutThrottle(e);
        continue;
      }
      if (answer) {
        await connection.setRemoteDescription({ type: "answer", sdp: answer });
        return;
      }
      await new Promise((r) => setTimeout(r, ANSWER_POLL_MS));
    }
  } catch (e) {
    if (mine !== run) return;
    setLink("cannot reach the console", "bad");
    console.warn(`[remote] signalling failed: ${String(e)}`);
    scheduleReconnect();
    return;
  }
  if (mine !== run) return;
  // Nobody answered. The console's control room polls slowly when nothing is
  // connected, so a first attempt timing out is ordinary rather than a fault —
  // it is said as a state and retried on the ladder.
  setLink("console not answering", "warn");
  scheduleReconnect();
}

function onMessage(raw: unknown): void {
  const message = parseConsoleMessage(raw);
  if (!message) return;
  switch (message.t) {
    case "hello":
      void answerChallenge(message.v, message.nonce);
      return;
    case "welcome":
      // Handled inside answerChallenge, which is holding the nonces this proof
      // has to be checked against.
      return;
    case "denied":
      // The console refused this device. Almost always a key that has been
      // rotated since — so the pairing is dropped rather than retried forever
      // on a credential nothing accepts.
      forgetPairing();
      pairing = null;
      run++;
      teardown();
      showPairing(true, message.why);
      return;
    case "snap":
      if (!authenticated) return;
      render(message);
      return;
    case "lvl":
      if (!authenticated) return;
      drawMeter(message.db);
      return;
    case "ack":
      if (!authenticated) return;
      onAck(message.id, message.ok, message.why);
      return;
  }
}

/// Prove this device holds the key, and check that the console does too.
///
/// The mutual half is the point: the room this page found the console on is
/// protected by a claim, but a stranger who claimed it FIRST would be answering
/// these offers, and an operator looking at a tablet cannot tell a fabricated
/// "On air" from a real one. So nothing renders until the console's own proof
/// checks out.
async function answerChallenge(version: number, consoleNonce: string): Promise<void> {
  const mine = run;
  const current = pairing;
  if (!current) return;
  if (version !== REMOTE_PROTOCOL_VERSION) {
    // Said as which side is behind, because that is the actionable half: both
    // ends ship in the same bundle, so one of the two tabs needs reloading.
    setLink("version mismatch — reload both", "bad");
    return;
  }
  const nonce = generateNonce();
  let proof: string;
  let expected: string;
  try {
    proof = await proofFor(current.key, "remote", consoleNonce, nonce);
    expected = await proofFor(current.key, "console", consoleNonce, nonce);
  } catch (e) {
    setLink("cannot authenticate", "bad");
    console.warn(`[remote] proof failed: ${String(e)}`);
    return;
  }
  if (mine !== run) return;
  const open = channel;
  if (!open || open.readyState !== "open") return;
  // The console's answer to our challenge is the next "welcome" on this
  // channel. Bound here rather than in onMessage so the nonces this proof is
  // checked against cannot be the wrong connection's.
  const waitForWelcome = (data: unknown): void => {
    const message = parseConsoleMessage(data);
    if (!message) return;
    if (message.t !== "welcome") {
      // Anything else before the welcome is out of order; the auth timeout on
      // the console's side settles it if this never arrives.
      onMessage(data);
      return;
    }
    if (!sameProof(expected, message.proof)) {
      // Somebody is answering on this room who does not hold the key. Never
      // rendered, never retried: a surface that showed a stranger's idea of the
      // service would be worse than no surface.
      setLink("this is not your console", "bad");
      run++;
      teardown();
      showPairing(
        true,
        "Something answered on this console's address but could not prove it is " +
          "your console. Nothing has been shown. Pair again at the desk.",
      );
      return;
    }
    authenticated = true;
    reconnectAttempt = 0;
    lastMessageMs = Date.now();
    consoleName.textContent = message.console;
    setLink("linked", "ok");
    open.onmessage = (event) => {
      if (mine !== run) return;
      lastMessageMs = Date.now();
      onMessage(event.data);
    };
  };
  open.onmessage = (event) => {
    if (mine !== run) return;
    lastMessageMs = Date.now();
    waitForWelcome(event.data);
  };
  try {
    open.send(JSON.stringify({ t: "auth", nonce, proof }));
  } catch (e) {
    console.warn(`[remote] could not send auth: ${String(e)}`);
    scheduleReconnect();
  }
}

// MARK: - Commands

function send(cmd: RemoteCommand): void {
  const open = channel;
  if (!open || open.readyState !== "open" || !authenticated) {
    setLink("not linked — nothing was sent", "bad");
    return;
  }
  const id = ++commandId;
  pending.set(id, cmd);
  try {
    open.send(JSON.stringify({ t: "cmd", id, cmd }));
  } catch (e) {
    pending.delete(id);
    setLink("could not send", "bad");
    console.warn(`[remote] send failed: ${String(e)}`);
  }
}

/// A refusal is shown as itself. The console words these for the person holding
/// the device, and it is the only place this page ever tells the operator
/// something it did not read off a snapshot.
function onAck(id: number, ok: boolean, why?: string): void {
  pending.delete(id);
  if (ok) {
    bandError.classList.remove("refused");
    return;
  }
  bandError.textContent = why ?? "refused";
  bandError.classList.add("refused");
  bandError.style.display = "";
}

armButton.addEventListener("click", () => send({ do: "arm" }));
holdButton.addEventListener("click", () => {
  // The intent is the OPPOSITE of what the console last said it was doing —
  // never a toggle on the wire (see lib/remoteProtocol.RemoteCommand).
  send({ do: "hold", on: !(latest?.transport.holding ?? false) });
});
endButton.addEventListener("click", () => askConfirm());
// Sliders send on RELEASE ("change"), not on every step of the drag
// ("input"). Each command the console lands is a line in the operator's event
// log, so one drag from 40% to 80% used to write some forty of them — enough to
// push a real failure out of the log tail both surfaces show. While dragging,
// the gate's readout follows the thumb locally so the operator still sees the
// number they are choosing.
//
// Neither slider is written under while a finger is on it, or while a released
// value has not come back from the desk yet. "Focused" is the wrong test for
// that: on a phone a touched range input is never focused, so snapshots used
// to snap the thumb back mid-drag (church tech team, 2026-10-28).
volume.addEventListener("input", () => {
  volumeReadout.textContent = faderLabel(Number(volume.value));
});
volume.addEventListener("change", () => {
  const v = Number(volume.value);
  // Held at the released value until a snapshot carries it back, or briefly
  // if none ever does: one built before the command landed would otherwise
  // snap the thumb back for half a second and look like it never took.
  volumePending = { v, until: Date.now() + VOLUME_PENDING_MS };
  send({ do: "volume", v });
});
gate.addEventListener("input", () => {
  const v = Number(gate.value);
  gateReadout.textContent = v <= GATE_FLOOR_MIN_DB ? "off" : `${v} dBFS`;
});
gate.addEventListener("change", () => {
  const v = Number(gate.value);
  gatePending = { v, until: Date.now() + VOLUME_PENDING_MS };
  send({ do: "gate", db: v <= GATE_FLOOR_MIN_DB ? null : v });
});

function syncSliderPct(input: HTMLInputElement): void {
  const min = Number(input.min || "0");
  const max = Number(input.max || "100");
  const val = Number(input.value || "0");
  const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
  input.style.setProperty("--pct", `${Math.max(0, Math.min(100, pct)).toFixed(2)}%`);
}

// A tap uses the slider’s own min/max/step and goes through the same single
// release, pending-value protection and acknowledgement as a drag.
function stepControls(slider: HTMLInputElement, held: () => boolean): () => void {
  const lower = need<HTMLButtonElement>(slider.id + "Down");
  const raise = need<HTMLButtonElement>(slider.id + "Up");
  function sync() {
    const offline = !authenticated || Date.now() - lastMessageMs > STALE_MS;
    slider.disabled = offline;
    lower.disabled = offline || slider.valueAsNumber <= Number(slider.min);
    raise.disabled = offline || slider.valueAsNumber >= Number(slider.max);
    slider.setAttribute("aria-valuetext", (slider === gate ? gateReadout : volumeReadout).textContent ?? "");
    syncSliderPct(slider);
  }
  function step(up: boolean) {
    sync();
    if (held() || (up ? raise : lower).disabled) return;
    if (up) slider.stepUp();
    else slider.stepDown();
    slider.dispatchEvent(new Event("input"));
    slider.dispatchEvent(new Event("change"));
  }
  lower.addEventListener("click", () => step(false));
  raise.addEventListener("click", () => step(true));
  slider.addEventListener("input", sync);
  return sync;
}

const syncGate = stepControls(gate, gateHeld);
const syncVolume = stepControls(volume, volumeHeld);

// Setup. Every pick names the value it wants; the console checks it, refuses
// while live, and the next snapshot shows what it actually took.
//
// Each picker gives up focus once its pick is sent: a phone leaves a select
// focused after its sheet closes, and a focused select is not repainted, so a
// refused pick would keep showing as chosen.
const pick = (select: HTMLSelectElement, command: () => RemoteCommand): void => {
  select.addEventListener("change", () => {
    send(command());
    select.blur();
  });
};
pick(setupInput, () => ({ do: "inputDevice", id: setupInput.value || null }));
pick(setupInputChannel, () => ({
  do: "inputChannel",
  ch: setupInputChannel.value === "" ? null : Number(setupInputChannel.value),
}));
pick(setupOutput, () => ({ do: "outputDevice", id: setupOutput.value || null }));
setupAdd.addEventListener("click", () => {
  const lang = setupAddLang.value;
  if (lang) send({ do: "feed", slot: setupFeedCount, enabled: true, lang });
});
setupRefresh.addEventListener("click", () => send({ do: "refreshDevices" }));
listenerSwitch.addEventListener("change", () =>
  send({ do: "listeners", on: listenerSwitch.checked }),
);
startFeedGo.addEventListener("click", () => {
  const lang = startFeed.value;
  if (lang) send({ do: "startFeed", lang });
});

/// End Session is the one control behind a confirm.
///
/// Not because the operator might not mean it, but because this device gets
/// carried around a building and put down on things. Everything else on this
/// page is recoverable in a second; this one takes the congregation's
/// translation away and costs a fresh handshake to get back.
function askConfirm(): void {
  confirmTitle.textContent = "End the session?";
  confirmBody.textContent = latest?.listeners.count
    ? `Every feed stops and the listener room closes. ${latest.listeners.count} ` +
      `phone${latest.listeners.count === 1 ? "" : "s"} listening right now will go silent.`
    : "Every feed stops and the listener room closes.";
  confirm.hidden = false;
  // A real dialog, not a panel drawn on top: the surface beneath is inert so
  // a keyboard or switch user cannot Tab to Hold behind it, focus starts on
  // the safe answer, and it goes back where it came from afterwards.
  confirmOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  releaseSurface = holdInert(surface);
  confirmNo.focus();
}
let confirmOpener: HTMLElement | null = null;
let releaseSurface: (() => void) | null = null;
function closeConfirm(): void {
  if (confirm.hidden) return;
  confirm.hidden = true;
  releaseSurface?.();
  releaseSurface = null;
  confirmOpener?.focus();
  confirmOpener = null;
}
confirmNo.addEventListener("click", closeConfirm);
confirmYes.addEventListener("click", () => {
  closeConfirm();
  send({ do: "end" });
});
confirm.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeConfirm();
});

// MARK: - Rendering

/// The last snapshot, so the clock can tick between them and Hold knows which
/// intent to send. The ONLY state this page keeps about the service, and it is
/// a copy of the console's rather than a belief of its own.
let latest: RemoteSnapshot | null = null;
const captionNodes = new Map<number, HTMLElement>();
/// Which feed's words are on screen. Sticky across snapshots so a feed
/// appearing or ending does not move the operator's reading.
let captionLanguage: string | null = null;
let renderedLogSeq = -1;

function render(snapshot: RemoteSnapshot): void {
  const gateChanged = latest?.input.floorDb !== snapshot.input.floorDb;
  latest = snapshot;
  // The desk skips unchanged samples, so moving the gate over a steady
  // signal needs to redraw the marker independently of level messages.
  if (gateChanged) drawMeter(meterDb);
  showAwaiting(false);

  // The console's own band reading, when it sends one (lib/remoteProtocol).
  // Read defensively like everything else off the wire; absent on an older
  // console, and then the tally and OUTPUT below stand alone as before.
  const sent = snapshot.transport.health;
  const health =
    sent && typeof sent.sentence === "string" && ["idle", "ok", "warn", "bad"].includes(sent.level)
      ? {
          level: sent.level,
          sentence: sent.sentence,
          ...(sent.quiet === true ? { quiet: true as const } : {}),
        }
      : null;
  const { cls, label } = tallyFor(
    snapshot.transport.kind,
    snapshot.transport.attempt,
    health ?? undefined,
  );
  tally.className = `tally ${cls}`;
  tally.textContent = label;
  const failed = snapshot.transport.kind === "failed" || health?.level === "bad";
  band.className = `statusband${snapshot.transport.live ? "" : " state-idle"}${failed ? " failed" : ""}`;

  // The transport is one slot, exactly as on the console: armed while idle,
  // Hold plus End while running.
  armButton.hidden = snapshot.transport.live;
  holdButton.hidden = !snapshot.transport.live;
  endButton.hidden = !snapshot.transport.live;
  holdButton.textContent = snapshot.transport.holding ? "Resume" : "Hold";
  holdButton.classList.toggle("engaged", snapshot.transport.holding);

  // Only overwritten when the console has something to say, so a refusal the
  // operator has not read yet is not wiped by the next snapshot half a second
  // later.
  if (snapshot.transport.error) {
    bandError.textContent = snapshot.transport.error;
    bandError.classList.remove("refused");
    bandError.style.display = "";
  } else if (!bandError.classList.contains("refused")) {
    bandError.textContent = "";
    bandError.style.display = "none";
  }

  const floor = snapshot.input.floorDb ?? GATE_FLOOR_MIN_DB;
  if (gatePending && (floor === gatePending.v || Date.now() > gatePending.until)) {
    gatePending = null;
  }
  if (!gateHeld() && !gatePending) {
    gate.value = String(floor);
    gateReadout.textContent =
      snapshot.input.floorDb === null ? "off" : `${snapshot.input.floorDb} dBFS`;
    gateReadout.className = `gate-readout${snapshot.input.floorDb === null ? "" : " engaged"}`;
  }
  inputDevice.textContent = snapshot.input.device;
  inputWarning.textContent = snapshot.input.silenceRisk ?? "";
  bleedWarning.textContent = snapshot.input.bleed ?? "";

  // Not "while focused": a slider keeps focus after a touch, and this one
  // would stop following the desk until someone tapped elsewhere.
  const deskVolume = snapshot.output.volume;
  if (
    volumePending &&
    (Math.abs(deskVolume - volumePending.v) < 1e-9 || Date.now() > volumePending.until)
  ) {
    volumePending = null;
  }
  if (!volumeHeld() && !volumePending) {
    volume.value = String(deskVolume);
    volumeReadout.textContent = faderLabel(deskVolume);
  }
  // Live-only, exactly as on the console: volume is an operating control, and
  // the two surfaces must not disagree about which controls a standby console
  // has.
  volumeRow.hidden = !snapshot.transport.live;
  syncGate();
  syncVolume();
  // OUTPUT says the band's verdict in the band's own words, so the device
  // cannot show one word over a sentence that means another. "Flowing" is
  // only ever said when audio flowed (the console's wall-clock reading), and
  // "Silent" is kept for the red alarm alone. With no band reading — an older
  // console — the old three words stand.
  const live = snapshot.transport.live && health !== null && health.level !== "idle";
  const old = {
    word: { standby: "Standby", flowing: "Flowing", silent: "Silent" }[snapshot.output.state],
    cls:
      snapshot.output.state === "standby"
        ? ""
        : snapshot.output.state === "flowing"
          ? " ok"
          : " warn",
  };
  const { word, cls: outCls } = !live
    ? old
    : health.level === "bad"
      ? // The tally's own word, so a feed that FAILED is not called Silent
        // here under a tally that says Failed.
        { word: label, cls: " bad" }
      : health.quiet === true
        ? { word: "Quiet", cls: " warn" }
        : health.level === "warn"
          ? // A hold or a reconnect has the tally's own word. The one warn
            // with a lit ON AIR tally is a feed quiet on the clock alone, and
            // "On air" over that sentence would be the contradiction again.
            // A hold is asked for before any feed reports holding, so it is
            // read from the hold itself, not from the feeds' state.
            {
              word: snapshot.transport.holding
                ? "On hold"
                : snapshot.transport.kind === "live"
                  ? "Quiet"
                  : label,
              cls: " warn",
            }
          : snapshot.output.state === "flowing"
            ? { word: "Flowing", cls: " ok" }
            : { word: "Waiting", cls: "" };
  outState.className = `outstate${outCls}`;
  outWord.textContent = word;
  outDetail.textContent = live ? health.sentence : snapshot.output.detail;

  renderFeeds(snapshot);
  // A setup block this build cannot read (a later console's shape) must not
  // take the captions and the log below it down with it.
  try {
    renderSetup(snapshot);
  } catch {
    setupBlock.hidden = true;
  }
  renderListeners(snapshot);
  renderCaptions(snapshot);
  renderLog(snapshot.log);
}

/// Fill a select only when its options changed, and set its value only when
/// nobody is in it, so a snapshot never closes a picker under a thumb.
function fillSelect(
  select: HTMLSelectElement,
  options: { value: string; label: string }[],
  value: string,
): void {
  const key = options.map((o) => `${o.value}\u0000${o.label}`).join("|");
  const replaced = select.dataset["options"] !== key;
  if (replaced) {
    select.dataset["options"] = key;
    select.replaceChildren(
      ...options.map((o) => {
        const option = document.createElement("option");
        option.value = o.value;
        option.textContent = o.label;
        return option;
      }),
    );
  }
  // Replacing the options drops the selection, so it is put back even then.
  if (replaced || document.activeElement !== select) select.value = value;
}

function renderSetup(snapshot: RemoteSnapshot): void {
  const setup = snapshot.setup;
  setupBlock.hidden = !setup;
  if (!setup) return;
  const live = snapshot.transport.live;
  // Anything but a real listing leaves the lists empty and the channel counts
  // at their defaults, which must not be shown as findings.
  const listing = setup.listing ?? "listed";
  const known = listing === "listed";
  setupLiveNote.textContent = live
    ? "Live — end the session to change these. They apply at the next Go Live."
    : listing === "refused"
      ? "The console could not list its audio devices. Allow the microphone on the laptop, then tap Refresh devices."
      : listing === "pending"
        ? "The console has not listed its audio devices yet. Tap Refresh devices."
        : "";

  const devices = (list: { id: string; label: string }[], saved: string | null) => {
    const options = [
      { value: "", label: "System default" },
      ...list.map((d) => ({ value: d.id, label: d.label || "Unnamed device" })),
    ];
    // A saved device the console can no longer see (the unplugged cable) is
    // shown as itself rather than silently reading as the default.
    if (saved !== null && !list.some((d) => d.id === saved)) {
      options.push({
        value: saved,
        label: known ? "Not connected — previously chosen" : "Previously chosen",
      });
    }
    return options;
  };
  fillSelect(setupInput, devices(setup.inputs, setup.inputId), setup.inputId ?? "");
  fillSelect(setupOutput, devices(setup.outputs, setup.outputId), setup.outputId ?? "");
  setupInputChannelField.hidden = setup.inputChannelCount <= 1;
  fillSelect(
    setupInputChannel,
    channelOptions(setup.inputChannelCount),
    setup.inputChannel === null ? "" : String(setup.inputChannel),
  );

  const outputs = outputChannelOptions(setup.outputChannelCount);
  const feeds = setup.slots.filter((slot) => slot.enabled);
  setupFeedCount = feeds.length;
  if (setupFeedRows.length !== feeds.length) {
    setupFeedRows = feeds.map((_, slot) => {
      const lang = document.createElement("select");
      lang.className = "feed-select";
      lang.setAttribute("aria-label", `Feed ${slot + 1} language`);
      const out = document.createElement("select");
      out.className = "feed-select";
      out.setAttribute("aria-label", `Feed ${slot + 1} output`);
      const remove = document.createElement("button");
      remove.className = "subtle";
      remove.textContent = "Remove";
      const row = { lang, out, remove, language: "" };
      pick(lang, () => ({ do: "feed", slot, lang: lang.value, cur: row.language }));
      pick(out, () => ({ do: "feed", slot, output: out.value, cur: row.language }));
      remove.addEventListener("click", () =>
        send({ do: "feed", slot, enabled: false, lang: row.language }),
      );
      return row;
    });
    setupFeeds.replaceChildren(
      ...setupFeedRows.map((row, slot) => {
        const field = document.createElement("div");
        field.className = "field";
        const label = document.createElement("span");
        label.className = "microlabel";
        label.textContent = `Feed ${slot + 1}`;
        field.append(label, row.lang, row.out, row.remove);
        return field;
      }),
    );
  }
  feeds.forEach((slot, i) => {
    const row = setupFeedRows[i]!;
    row.language = slot.language;
    const taken = new Set(feeds.filter((_, j) => j !== i).map((f) => f.language));
    const languages = GEMINI_TARGETS.filter((t) => !taken.has(t.code)).map((t) => ({
      value: t.code,
      label: t.name,
    }));
    if (!isGeminiTarget(slot.language)) {
      languages.push({ value: slot.language, label: `${geminiTargetName(slot.language)} (not on this device)` });
    }
    fillSelect(row.lang, languages, slot.language);
    const outs = outputs.some((o) => o.value === slot.output)
      ? outputs
      : [...outputs, { value: slot.output, label: `${slot.output} (not on this device)` }];
    fillSelect(row.out, outs, slot.output);
  });
  const addable = GEMINI_TARGETS.filter((t) => !feeds.some((f) => f.language === t.code)).map((t) => ({
    value: t.code,
    label: t.name,
  }));
  const keep = addable.some((o) => o.value === setupAddLang.value)
    ? setupAddLang.value
    : (addable[0]?.value ?? "");
  fillSelect(setupAddLang, addable, keep);

  const plural = (n: number, word: string) => `${n} ${word} channel${n === 1 ? "" : "s"}`;
  setupChannels.textContent = known
    ? `The console's browser sees ${plural(setup.inputChannelCount, "input")} and ` +
      `${plural(setup.outputChannelCount, "output")}.`
    : "";

  for (const control of [
    setupInput,
    setupInputChannel,
    setupOutput,
    setupRefresh,
    setupAddLang,
    ...setupFeedRows.flatMap((row) => [row.lang, row.out, row.remove]),
  ]) {
    control.disabled = live;
  }
  setupAdd.disabled = live || addable.length === 0;
}

function buildTraceBars(buckets: number[] | undefined): HTMLDivElement | null {
  if (!buckets || buckets.length === 0) return null;
  const wrap = document.createElement("div");
  wrap.className = "trace-bars";
  wrap.setAttribute("aria-hidden", "true");
  for (const raw of buckets) {
    const v = Math.max(0, Math.min(1, raw));
    const bar = document.createElement("span");
    bar.className = `trace-bar${v > 0.08 ? " lit" : ""}`;
    bar.style.setProperty("--h", `${Math.max(14, Math.round(v * 100))}%`);
    wrap.append(bar);
  }
  return wrap;
}

function renderFeeds(snapshot: RemoteSnapshot): void {
  const rows: HTMLElement[] = [];
  if (snapshot.transport.live && snapshot.activity?.speaker?.length) {
    const speakerRow = document.createElement("div");
    speakerRow.className = "feed-row feed-speaker";
    const head = document.createElement("div");
    head.className = "feed-head";
    const name = document.createElement("span");
    name.className = "feed-name";
    name.textContent = "Speaker";
    const src = document.createElement("span");
    src.className = "feed-chan";
    src.textContent = snapshot.input.device;
    head.append(name, src);
    speakerRow.append(head);
    const bars = buildTraceBars(snapshot.activity.speaker);
    if (bars) speakerRow.append(bars);
    rows.push(speakerRow);
  }
  for (const feed of snapshot.feeds) {
    const row = document.createElement("div");
    row.className = `feed-row ${feed.cls}`.trim();
    const head = document.createElement("div");
    head.className = "feed-head";
    const name = document.createElement("span");
    name.className = "feed-name";
    name.textContent = feed.name;
    const route = document.createElement("span");
    route.className = "feed-chan";
    route.textContent = feed.route;
    head.append(name, route);
    const foot = document.createElement("div");
    foot.className = "feed-foot";
    const state = document.createElement("span");
    state.className = "feed-state";
    const dot = document.createElement("span");
    dot.className = "dot";
    state.append(dot, document.createTextNode(feed.stateWord));
    const count = document.createElement("span");
    count.className = "feed-count";
    count.textContent = feed.count;
    foot.append(state, count);
    const bars = snapshot.transport.live ? buildTraceBars(snapshot.activity?.feeds[feed.language]) : null;
    if (bars) row.append(head, bars, foot);
    else row.append(head, foot);
    rows.push(row);
  }
  feedsEl.replaceChildren(...rows);

  // The language picker for a feed the console would start on request. Rebuilt
  // only when the menu actually changes, so it does not close under a thumb
  // that is halfway through opening it.
  const options = snapshot.startable.map((s) => `${s.code}:${s.name}`).join("|");
  if (startFeed.dataset["options"] !== options) {
    startFeed.dataset["options"] = options;
    startFeed.replaceChildren(
      ...snapshot.startable.map((s) => {
        const option = document.createElement("option");
        option.value = s.code;
        option.textContent = s.name;
        return option;
      }),
    );
  }
  startFeedField.hidden = snapshot.startable.length === 0;
}

function renderListeners(snapshot: RemoteSnapshot): void {
  listenerBlock.hidden = false;
  const { enabled, room, count, extra } = snapshot.listeners;
  // A checkbox can stay focused after a tap, including a refused retry.
  // Setting checked here never fires a second change command.
  listenerSwitch.checked = enabled;
  listenerCode.textContent = room ?? "------";
  listenerCode.className = `listener-code${room === null ? " listener-code-idle" : ""}`;
  // An honest gap: a dash for a room that was never opened, never a zero that
  // reads as "nobody is listening".
  const open = snapshot.transport.live && enabled && room !== null;
  roomSummary.textContent = open && room ? `${room} · ${count} listening` : "";
  listenerCount.textContent = open ? String(count) : "—";
  listenerCount.className = `listener-count${open ? "" : " listener-count-idle"}`;
  listenerExtra.textContent = extra === null ? "" : `On request: ${extra}`;
  listenerExtra.style.display = extra === null ? "none" : "";
}

function renderCaptions(snapshot: RemoteSnapshot): void {
  const languages = Object.keys(snapshot.captions);
  const options = languages.join("|");
  if (captionFeed.dataset["options"] !== options) {
    captionFeed.dataset["options"] = options;
    captionFeed.replaceChildren(
      ...snapshot.feeds
        .filter((feed) => languages.includes(feed.language))
        .map((feed) => {
          const option = document.createElement("option");
          option.value = feed.language;
          option.textContent = feed.name;
          return option;
        }),
    );
    // One feed needs no picker.
    captionFeed.hidden = languages.length < 2;
  }
  if (captionLanguage === null || !languages.includes(captionLanguage)) {
    captionLanguage = languages[0] ?? null;
  }
  if (captionLanguage !== null) captionFeed.value = captionLanguage;
  const lines = captionLanguage === null ? [] : (snapshot.captions[captionLanguage] ?? []);
  paintCaptions(lines, snapshot.transport.live);
}

captionFeed.addEventListener("change", () => {
  captionLanguage = captionFeed.value;
  captionNodes.clear();
  captionsEl.replaceChildren();
  if (latest) renderCaptions(latest);
});

/// Reconciled by line id, exactly as both the console's caption pane and the
/// listener page's do it, so a line arriving never rebuilds the pane out from
/// under a reader's scroll.
function paintCaptions(lines: CaptionLine[], live: boolean): void {
  if (lines.length === 0) {
    const text = live ? "Waiting for speech…" : "Captions appear here once the console goes live.";
    const existing = captionNodes.get(-1);
    if (existing) {
      if (existing.textContent !== text) existing.textContent = text;
      return;
    }
    captionsEl.replaceChildren();
    captionNodes.clear();
    const placeholder = document.createElement("div");
    // A placeholder never carries the ember caret: the caret means words are
    // arriving, and DESIGN.md reserves it for exactly that.
    placeholder.className = "placeholder";
    placeholder.textContent = text;
    captionNodes.set(-1, placeholder);
    captionsEl.append(placeholder);
    return;
  }
  if (captionNodes.has(-1)) {
    captionsEl.replaceChildren();
    captionNodes.clear();
  }
  const nearBottom =
    captionsEl.scrollHeight - captionsEl.scrollTop - captionsEl.clientHeight < 40;
  const seen = new Set<number>();
  for (const line of lines) {
    seen.add(line.id);
    let node = captionNodes.get(line.id);
    if (!node) {
      node = document.createElement("div");
      node.dir = "auto";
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

/// Appended by seq, never rebuilt — the console's own log pane learned this the
/// hard way (a rebuild on every update collapsed the operator's scroll).
///
/// The console sends a tail, so a device that was asleep for an hour comes back
/// to the last twenty lines and no gap marker. That is the honest amount: the
/// full record is on the console, and this pane is for what just happened.
function renderLog(entries: LogEntry[]): void {
  if (entries.length === 0) {
    if (logEl.childElementCount === 0) {
      const empty = document.createElement("div");
      empty.className = "log-empty";
      empty.textContent = "No events yet.";
      logEl.append(empty);
    }
    return;
  }
  const newest = entries[entries.length - 1]?.seq ?? -1;
  // A console that restarted, or whose log was cleared, restarts its seq below
  // our cursor. Start the pane again rather than showing nothing forever.
  if (newest < renderedLogSeq) {
    logEl.replaceChildren();
    renderedLogSeq = -1;
  }
  if (logEl.querySelector(".log-empty")) logEl.replaceChildren();
  let appended = false;
  for (const entry of entries) {
    if (entry.seq <= renderedLogSeq) continue;
    const row = document.createElement("div");
    row.className = `log-row ${entry.kind}`;
    const time = document.createElement("span");
    time.className = "log-time";
    const at = new Date(entry.atMs);
    time.textContent = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}:${String(at.getSeconds()).padStart(2, "0")}`;
    const text = document.createElement("span");
    text.textContent = entry.message;
    row.append(time, text);
    logEl.append(row);
    renderedLogSeq = entry.seq;
    appended = true;
  }
  while (logEl.childElementCount > 60) logEl.firstElementChild?.remove();
  if (appended) logEl.scrollTop = logEl.scrollHeight;
}

// MARK: - The meter

/// The ember scale, drawn from the level messages the console sends at 10 Hz.
///
/// Segments rather than a bar, and the console's own thresholds: lamp gold up
/// to −12 dB, amber to −6, warm red above. A remote whose meter used different
/// marks from the booth's would make two instruments disagree about the same
/// signal, which is the one thing this surface must never do.
const SEGMENTS = 40;
let meterDb = DBFS_FLOOR;
function drawMeter(db: number): void {
  meterDb = db;
  inputLevel.textContent = db > DBFS_FLOOR ? `${Math.round(db)} dBFS` : "— dBFS";
  const context = vu.getContext("2d");
  if (!context) return;
  const { width, height } = vu;
  context.clearRect(0, 0, width, height);
  const lit = Math.max(0, Math.min(1, (db - DBFS_FLOOR) / -DBFS_FLOOR));
  const gap = 2;
  const segment = (width - gap * (SEGMENTS - 1)) / SEGMENTS;
  for (let i = 0; i < SEGMENTS; i++) {
    const at = (i + 1) / SEGMENTS;
    const atDb = DBFS_FLOOR + at * -DBFS_FLOOR;
    const on = at <= lit;
    context.fillStyle = on
      ? atDb >= -6
        ? "#e0654e"
        : atDb >= -12
          ? "#f0b429"
          : "#ffc875"
      : "#181b1f";
    context.fillRect(i * (segment + gap), 0, segment, height);
  }
  // The gate's mark, so the fader can be set against the signal it is holding
  // back — the same reading the console's own meter well carries.
  const floor = latest?.input.floorDb ?? null;
  if (floor !== null) {
    const x = ((floor - DBFS_FLOOR) / -DBFS_FLOOR) * width;
    context.fillStyle = "#f0efe9";
    context.fillRect(Math.min(width - 2, Math.max(0, x)), 0, 2, height);
  }
}

/// The printed dBFS ruler under the meter, on the console's own scale.
for (const db of [-80, -60, -40, -20, -12, -6, 0]) {
  const tick = document.createElement("span");
  tick.className = "db-tick";
  tick.style.left = `${((db - DBFS_FLOOR) / -DBFS_FLOOR) * 100}%`;
  tick.textContent = String(db);
  ruler.append(tick);
}

gate.min = String(GATE_FLOOR_MIN_DB);
gate.max = String(GATE_FLOOR_MAX_DB);
gate.step = "1";
syncSliderPct(gate);
syncSliderPct(volume);

// Drawn once at rest, before any level arrives. An empty well reads as a
// broken canvas; a meter showing silence reads as an instrument at rest, which
// is what it is.
drawMeter(DBFS_FLOOR);

// MARK: - Liveness and the clock

/// The elapsed clock runs here rather than being pushed, so it ticks once a
/// second instead of stepping twice — and so it keeps counting through a
/// snapshot the console had no reason to send.
window.setInterval(() => {
  if (!latest) return;
  // Counted only while the console is answering. A clock that keeps running
  // on a link that has gone says the service is going on, which this device
  // no longer knows.
  const linked = authenticated && Date.now() - lastMessageMs <= STALE_MS;
  syncGate();
  syncVolume();
  if (!linked) {
    drawMeter(DBFS_FLOOR);
    /* the last time shown stands, dimmed with the rest of the surface */
  } else if (latest.transport.live) {
    const since = latest.transport.elapsedMs + (Date.now() - latest.atMs);
    const total = Math.floor(since / 1000);
    const minutes = String(Math.floor(total / 60)).padStart(2, "0");
    elapsed.textContent = `${minutes}:${String(total % 60).padStart(2, "0")}`;
  } else {
    elapsed.textContent = "00:00";
  }

  // SILENCE IS AS LOUD HERE AS ON THE CONSOLE. A link that has gone away looks
  // exactly like a console with nothing new to say, so the surface says which
  // it is rather than showing a state that stopped being true minutes ago.
  if (authenticated && Date.now() - lastMessageMs > STALE_MS) {
    setLink("no reply from the console", "bad");
    surface.classList.add("stale");
    scheduleReconnect();
  } else if (authenticated) {
    surface.classList.remove("stale");
  } else {
    // The link closed and is being rebuilt: teardown clears `authenticated`
    // at once, so the check above never fired and the last tally — ON AIR —
    // stood undimmed for as long as the console stayed away.
    surface.classList.add("stale");
  }
}, 1000);

/// A tablet's radio sleeps with its screen. Coming back is the moment to check
/// the link rather than to trust it — the same reason the listener page watches
/// its own visibility.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (!authenticated || Date.now() - lastMessageMs > STALE_MS) {
    reconnectAttempt = 0;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    void connect();
  }
});

// MARK: - Start

/// This page cannot pair over a plain `http://` address, and it has to say so
/// in those words.
///
/// The pairing proof is HMAC-SHA-256 through `crypto.subtle`, and SubtleCrypto
/// is only exposed in a SECURE CONTEXT — https, or localhost. Everything else
/// on the page works fine over http, which is the trap: the obvious way to try
/// this is `http://<laptop-ip>:5173/remote` from a phone on the church wifi,
/// and without this check that ends at "cannot authenticate" with no hint that
/// the ADDRESS is the problem. A volunteer would reasonably conclude the
/// feature is broken.
///
/// Checked before connecting rather than at the point of failure, so nothing
/// is attempted that cannot finish.
if (!window.isSecureContext) {
  showPairing(
    true,
    "This page needs a secure address. Pairing uses browser cryptography that " +
      "only works over https:// (or on the laptop itself), so a plain " +
      "http://<address> on the local network cannot pair. Open the console's " +
      "own https address on this device — the same one the console is on.",
  );
  pairLink.hidden = true;
  pairGo.hidden = true;
} else if (pairing) {
  showPairing(false);
  showAwaiting(true);
  setLink("connecting…", "warn");
  void connect();
} else {
  showPairing(true);
}

// Kept for the pairing panel's placeholder, so the example link matches the
// deployment the operator is actually on.
pairLink.placeholder = pairingUrl(location.href, {
  room: "ABC345",
  key: "00000000000000000000000000000000",
});
