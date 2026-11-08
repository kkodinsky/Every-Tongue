/// Laptop side of listener streaming: one sender, many phones.
///
/// Publishes a test tone to every listener that joins with the room code. This
/// is the console's eventual role — today it broadcasts a blip so the WebRTC
/// path can be measured end to end on a real phone, which the same-page
/// loopback in the background-audio spike could not do (iOS Safari has no
/// HTMLMediaElement.captureStream, so that test fell back to a Web Audio source
/// that suspended alongside the receiver).
///
/// One RTCPeerConnection per listener — a mesh, not an SFU. At the ~30 listeners
/// this is designed for, that is roughly 1 Mbps of upstream on the LAN and
/// thirty Opus encoders. Beyond that it needs an SFU, and the signalling layer
/// is deliberately unaware of which it is talking to.
import "./spike.css";
import { LISTEN_PATH } from "./lib/joinQr";
import { blipToneUrl } from "./lib/toneWav";
import {
  generateHostSecret,
  generateRoomCode,
  iceGathered,
  SignalClient,
  SignalError,
} from "./lib/signaling";

/// Console actions need the room's secret (api/signal.ts); this test page
/// claims its room with one the same way the real console does.
const hostSecret = generateHostSecret();

/// Longer than any test run; the tone loops if a service outlasts it.
const TONE_SECONDS = 300;
/// A joining listener waits this long at worst before being answered. Fast
/// enough to feel immediate, slow enough to be nearly free.
const POLL_MS = 1000;

/// Public STUN only. No TURN, deliberately: TURN would relay media through a
/// server and cost money per byte, which is exactly what this design avoids.
/// On one LAN, host candidates connect without either.
const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];

const codeEl = document.getElementById("code") as HTMLElement;
const joinUrlEl = document.getElementById("joinUrl") as HTMLElement;
const startBtn = document.getElementById("start") as HTMLButtonElement;
const stopBtn = document.getElementById("stop") as HTMLButtonElement;
const peersEl = document.getElementById("peers") as HTMLElement;
const countEl = document.getElementById("count") as HTMLElement;
const logEl = document.getElementById("log") as HTMLDivElement;

const startedAt = performance.now();
function log(message: string): void {
  const at = ((performance.now() - startedAt) / 1000).toFixed(2).padStart(7, " ");
  logEl.textContent += `${at}s  ${message}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

const signal = new SignalClient();
const peers = new Map<string, RTCPeerConnection>();
let room: string | null = null;
let toneStream: MediaStream | null = null;
let toneEl: HTMLAudioElement | null = null;
let polling = false;

function renderPeers(): void {
  countEl.textContent = peers.size > 0 ? `· ${peers.size}` : "";
  if (peers.size === 0) {
    peersEl.textContent = "Nobody has joined yet.";
    return;
  }
  peersEl.replaceChildren(
    ...[...peers.entries()].map(([id, pc]) => {
      const row = document.createElement("div");
      row.textContent = `${id.slice(0, 8)} — ${pc.connectionState}`;
      return row;
    }),
  );
}

/// The tone is played through a media element and captured from it, rather than
/// synthesised in an AudioContext. On the laptop either would work; keeping the
/// same shape as the listener side means the sender is never the thing that
/// suspends.
async function startTone(): Promise<MediaStream> {
  const el = document.createElement("audio");
  el.src = blipToneUrl(TONE_SECONDS);
  el.loop = true;
  // Quiet, but NOT muted. Chrome classifies a muted element as background media
  // and pauses it to save power — play() is aborted outright — which would stop
  // the broadcast the moment the operator switched tabs. Audible media is
  // exempt from that policy, so a low volume is the only safe way to keep the
  // tone unobtrusive. Turn the laptop down rather than muting here.
  el.volume = 0.15;
  document.body.appendChild(el);
  toneEl = el;
  await el.play();

  const capture = el as HTMLAudioElement & { captureStream?: () => MediaStream };
  if (typeof capture.captureStream !== "function") {
    throw new Error("this browser cannot capture from a media element — use Chrome on the laptop");
  }
  const captured = capture.captureStream();
  if (captured.getAudioTracks().length === 0) {
    throw new Error("captured stream carried no audio track");
  }
  return captured;
}

async function answer(peer: string, offerSdp: string): Promise<void> {
  if (!room || !toneStream) return;
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  peers.set(peer, pc);
  pc.onconnectionstatechange = () => {
    log(`${peer.slice(0, 8)}: ${pc.connectionState}`);
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      peers.delete(peer);
      pc.close();
    }
    renderPeers();
  };
  // The stream argument is NOT optional in practice: addTrack(track) alone
  // leaves the track unassociated, and the receiver then gets an ontrack event
  // with an EMPTY streams array. That silently cost a whole test run.
  const [audio] = toneStream.getAudioTracks();
  if (!audio) throw new Error("tone stream lost its audio track");
  pc.addTrack(audio, toneStream);
  await pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
  await pc.setLocalDescription(await pc.createAnswer());
  // Full candidate set before publishing, so the join costs two messages and
  // needs no trickle channel.
  await iceGathered(pc);
  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw new Error("no local description after createAnswer");
  await signal.sendAnswer(room, peer, sdp, hostSecret);
  log(`${peer.slice(0, 8)}: answered`);
  renderPeers();
}

async function poll(): Promise<void> {
  while (polling && room) {
    try {
      const offers = await signal.pullOffers(room, hostSecret);
      for (const offer of offers) {
        log(`${offer.peer.slice(0, 8)}: offer received`);
        // Per-listener failures must not kill the poll loop; one phone on a bad
        // network cannot be allowed to take the broadcast down.
        answer(offer.peer, offer.sdp).catch((e: unknown) =>
          log(`${offer.peer.slice(0, 8)}: answer FAILED — ${String(e)}`),
        );
      }
    } catch (e) {
      if (e instanceof SignalError && e.code === "not_configured") {
        log("signalling store not provisioned — add Upstash Redis to the Vercel project");
        stop();
        return;
      }
      log(`poll failed — ${String(e)}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

function stop(): void {
  polling = false;
  for (const pc of peers.values()) pc.close();
  peers.clear();
  toneEl?.pause();
  toneStream?.getTracks().forEach((t) => t.stop());
  toneStream = null;
  room = null;
  startBtn.disabled = false;
  stopBtn.disabled = true;
  codeEl.textContent = "------";
  joinUrlEl.textContent = "stopped";
  renderPeers();
  log("stopped");
}

startBtn.addEventListener("click", () => {
  startBtn.disabled = true;
  void (async () => {
    try {
      toneStream = await startTone();
      room = generateRoomCode();
      codeEl.textContent = room;
      const url = new URL(LISTEN_PATH, location.href);
      url.searchParams.set("room", room);
      joinUrlEl.textContent = url.toString();
      stopBtn.disabled = false;
      polling = true;
      log(`broadcasting in room ${room}`);
      void poll();
    } catch (e) {
      startBtn.disabled = false;
      log(`could not start — ${String(e)}`);
    }
  })();
});

stopBtn.addEventListener("click", stop);
(document.getElementById("copyLog") as HTMLButtonElement).addEventListener("click", () => {
  void navigator.clipboard.writeText(logEl.textContent ?? "");
});

log("ready");
