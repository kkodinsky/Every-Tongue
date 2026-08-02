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
import "./spike.css";
import { rtcProgress } from "./lib/rtcProgress";
import { iceGathered, normalizeRoomCode, generatePeerId, SignalClient, SignalError } from "./lib/signaling";

const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];
const ANSWER_POLL_MS = 700;
const ANSWER_TIMEOUT_MS = 25000;

const codeEntry = document.getElementById("codeEntry") as HTMLInputElement;
const joinBtn = document.getElementById("join") as HTMLButtonElement;
const statusEl = document.getElementById("status") as HTMLElement;
const beginBtn = document.getElementById("beginWindow") as HTMLButtonElement;
const endBtn = document.getElementById("endWindow") as HTMLButtonElement;
const verdictEl = document.getElementById("verdict") as HTMLElement;
const wallEl = document.getElementById("wall") as HTMLElement;
const audioEl = document.getElementById("audio") as HTMLElement;
const ratioEl = document.getElementById("ratio") as HTMLElement;
const logEl = document.getElementById("log") as HTMLDivElement;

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
const player = document.createElement("audio");
player.autoplay = true;
document.body.appendChild(player);
for (const evt of ["play", "playing", "pause", "waiting", "stalled", "suspend", "error"]) {
  player.addEventListener(evt, () => log(`player: ${evt}`));
}

let receiver: RTCPeerConnection | null = null;
let mark: number | null = null;
let wallStart: number | null = null;

// Prefill from the join URL the console shows, so scanning or tapping the link
// is a one-tap join.
const fromUrl = new URLSearchParams(location.search).get("room");
if (fromUrl) codeEntry.value = fromUrl.toUpperCase();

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
    const stream = e.streams[0];
    if (!stream) return;
    player.srcObject = stream;
    // play() is called inside the tap that started this join, which is what iOS
    // requires; a rejection here is logged rather than swallowed, because a
    // silent block would look identical to a suspension in the results.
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
    }
  };

  // recvonly: the phone is a listener and must never be asked for microphone
  // permission. A congregant should not see a mic prompt to hear a sermon.
  pc.addTransceiver("audio", { direction: "recvonly" });
  await pc.setLocalDescription(await pc.createOffer());
  await iceGathered(pc);
  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw new Error("no local description");

  await signal.sendOffer(room, peer, sdp);
  log(`offer sent to room ${room}`);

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

    // A degraded reading cannot support a verdict — the element clock advances
    // whether or not packets arrive, which is how the first run produced a
    // false pass.
    const result = degraded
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
