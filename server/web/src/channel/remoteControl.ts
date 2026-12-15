/// The console's side of a paired remote surface: one control room, many
/// devices, all of them mirrors of this console.
///
/// STRICTLY ADDITIVE, on the same terms as listenerBroadcast.ts and for the
/// same reason. Nothing here touches capture, the engine or the output graph
/// except through the command handler the store hands in, every per-peer
/// operation is individually contained, and stop() is unconditional. If every
/// line of this file fails, the service carries on with nobody the wiser except
/// whoever is holding the iPad.
///
/// IT RUNS ON A ROOM OF ITS OWN, and that is the decision everything else
/// follows from. The obvious design is to ride the listener room's poll — the
/// offers already come through there. But the listener room does not exist until
/// the console is live (a room with no feeds is a room with nothing to serve),
/// and the first thing a remote has to be able to do is GO LIVE. A control
/// surface that only works once somebody at the desk has already started the
/// service solves nothing: the desk is exactly where nobody is standing.
///
/// So: a permanent room code of its own, a claim of its own, and a poll of its
/// own that runs whenever the console is open (always, since 2026-12-11). The listener path is not
/// modified at all by this file's existence, which is the property that matters
/// most about it.
///
/// WHAT IT COSTS. The poll is the only thing here that reaches our
/// infrastructure, and it is tiered to keep a console that is left open all week
/// from becoming a standing bill: 2 s while a session is running and nothing is
/// connected (a device should join within a breath), 8 s once something is
/// connected, 5 s while idle, backing off to 20 s once the console has sat
/// unwatched for a few minutes. Worst case is a few thousand requests a day
/// against a limit of 2400 a MINUTE (api/signal.ts, RATE_LIMIT_MAX), and the
/// steady state of a console in a cupboard is one request every twenty seconds.
///
/// Remote control has no off switch since 2026-12-11, so every open console
/// runs this room — including the many that will never pair anything. Until a
/// device has paired with this console it polls once every fifteen seconds
/// while idle, and quickens while the pairing code is on screen in Settings
/// (the one place a device can be paired from) or a session is live. That
/// keeps an unused, idle remote under six thousand requests a day per console.
import { billingEnabled } from "../lib/site";
import {
  AUTH_TIMEOUT_MS,
  describeCommand,
  LEVEL_MS,
  parseRemoteMessage,
  SNAPSHOT_HEARTBEAT_MS,
  REMOTE_CHANNEL,
  REMOTE_PROTOCOL_VERSION,
  SNAPSHOT_MS,
  type RemoteCommand,
  type RemoteSnapshot,
} from "../lib/remoteProtocol";
import { generateNonce, proofFor, sameProof } from "../lib/remoteAuth";
import {
  generateHostSecret,
  isValidHostSecret,
  SignalError,
  type PendingOffer,
  type SignalClient,
} from "../lib/signaling";
import { iceGathered } from "../lib/signaling";
import { DBFS_FLOOR } from "../lib/audioMath";
import type { KeyValueStorage } from "../lib/settings";

/// Public STUN only, exactly as the listener path: a TURN relay would put this
/// on a paid server, and a venue where the booth laptop and the booth iPad
/// cannot reach each other directly is a diagnosis rather than a cost.
export const REMOTE_ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];

/// A booth has one iPad, occasionally two. Past this something is wrong —
/// a device reconnecting in a loop, or somebody with the pairing code who
/// should not have it — and refusing loudly beats fanning out snapshots.
export const MAX_REMOTES = 4;

/// Unauthenticated peers allowed to be negotiating at once. Separate from the
/// cap above and much tighter: an authenticated remote is a device the church
/// paired, an unauthenticated one is anybody who reached the room, and the only
/// legitimate reason to have two is a device rebuilding over a flaky wifi.
const MAX_PENDING = 2;

/// How long an unproved peer may hold one of those slots, counted from the
/// moment it knocked rather than from its channel opening. A device that got an
/// answer and then walked out of wifi range never opens a channel, so the auth
/// timer in challenge() never starts — and the browser may sit in "checking"
/// far longer than this before it calls the connection failed. Two such peers
/// would otherwise lock the booth's own iPad out for as long as that takes.
export const NEGOTIATE_TIMEOUT_MS = 30_000;

/// How long a peer's last words get before its connection is torn down. A
/// refusal sent and followed at once by RTCPeerConnection.close() is discarded
/// with the rest of the buffer, so the device never learns it was refused and
/// retries forever on a key nothing accepts. Closing the CHANNEL first runs its
/// graceful closing procedure, which sends what is queued; this is only the
/// ceiling for a channel that never reports closed.
export const FAREWELL_MS = 1000;

/// Poll cadences, in the order the comment at the top of this file explains
/// them.
/// With something already connected the poll is no longer about that device —
/// its channel is peer-to-peer and needs nothing from a server. It is about the
/// SECOND device: a booth pairing a phone alongside its tablet must not sit
/// through half a minute of "console not answering". So this stays comfortably
/// inside the remote page's own answer window (remote.ts, ANSWER_TIMEOUT_MS =
/// 20 s), which means a device pairs on its FIRST attempt rather than on a rung
/// of its reconnect ladder. It also renews the room's claim many times over
/// before it could lapse (api/signal.ts, ROOM_TTL_SECONDS = 180).
const POLL_CONNECTED_MS = 8000;
const POLL_LIVE_MS = 2000;
const POLL_IDLE_MS = 5000;
const POLL_IDLE_SLOW_MS = 20_000;
/// No device has ever paired with this console, and the pairing code is not on
/// screen: nobody can be trying to join. Inside the room's claim (180 s), so
/// the room stays this console's.
///
/// 15 s, inside the remote page's own 20 s answer window (remote.ts,
/// ANSWER_TIMEOUT_MS): a device this console has forgotten pairing with (a
/// cleared browser) still gets answered on its first offer.
export const POLL_UNPAIRED_MS = 15_000;
/// How long an idle console with nobody watching polls at the quicker rate
/// before it backs off. Five minutes covers the pre-service window where
/// somebody is actually picking the iPad up.
const IDLE_PATIENCE_MS = 5 * 60_000;
/// How long a deferred offer is worth answering: the remote page's own answer
/// window (remote.ts, ANSWER_TIMEOUT_MS). Past it the device has already moved
/// to a fresh offer of its own.
const OFFER_PATIENCE_MS = 20_000;
/// How often a room whose plan re-check was refused asks again.
const REFUSED_POLL_MS = 30_000;

/// How eagerly to look for a device, given what the console is doing.
///
/// Pure and exported so the arithmetic in this file's header is a thing a test
/// asserts rather than a claim in a comment — the same reason `connectionAction`
/// and `planReconnect` are functions instead of nested conditions inside a
/// handler. What it decides is whether a console left open in a cupboard all
/// week is a standing bill.
export function pollDelayFor(state: {
  connected: number;
  live: boolean;
  idleForMs: number;
  /// A device has paired with this console at some point. Absent counts as
  /// yes, the cadence this file had before remote control was always on.
  everPaired?: boolean;
  /// The pairing code is on screen in Settings right now.
  pairingShown?: boolean;
}): number {
  // Something is connected, so this rate is set by what a SECOND device needs
  // in order to pair on its first attempt — see POLL_CONNECTED_MS.
  if (state.connected > 0) return POLL_CONNECTED_MS;
  // Mid-service with nothing connected: somebody is about to pick the device
  // up, and a join should land within a breath. Before the unpaired rule: a
  // live service is no time to be slow about a device, paired or not.
  if (state.live) return POLL_LIVE_MS;
  // Nobody has ever paired and nobody can be pairing now: the slow idle poll.
  if (state.everPaired === false && !state.pairingShown) return POLL_UNPAIRED_MS;
  return state.idleForMs > IDLE_PATIENCE_MS ? POLL_IDLE_SLOW_MS : POLL_IDLE_MS;
}

/// Where the secret for the remote room's claim lives. Keyed by room, like the
/// listener path's, so two churches' consoles in one browser are two rooms.
const HOST_SECRET_PREFIX = "clt.remoteHost.";

function browserStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export interface RemoteControlDeps {
  signal: SignalClient;
  /// The room this console is found on and the key a device must prove it
  /// holds. Read fresh on every use rather than captured, so "Unpair devices"
  /// takes effect on the next handshake without restarting anything.
  pairing: () => { room: string; key: string };
  /// Everything the remote renders, built by the store.
  snapshot: () => Omit<RemoteSnapshot, "t" | "atMs">;
  /// The input level right now, or null when nothing is being measured. Sent
  /// on its own fast message so the remote's meter is a meter.
  level: () => number | null;
  /// Applies one command. Returns the refusal a person can act on, or null when
  /// it went through — the store owns every rule about what may happen when.
  apply: (cmd: RemoteCommand) => string | null;
  /// What this console calls itself, for the remote's header.
  name: () => string;
  /// Whether a session is running, which is all this file needs the transport
  /// for: it decides how eagerly to poll.
  isLive: () => boolean;
  /// A line for the operator's own event log. Every command a remote lands goes
  /// through here — see applyCommand.
  onEvent: (message: string) => void;
  onError: (message: string) => void;
  onChange: () => void;
  /// Called when this control room stopped ITSELF — its code is held by
  /// another console, or the deployment cannot signal at all. The owner must
  /// hear about it: a stopped instance it still holds would make every later
  /// start a no-op, and Settings would wait on a room that is never opening.
  onStopped?: (why: "room_taken" | "not_configured" | "no_plan") => void;
  /// The server will not open the room for this organization (no plan, or
  /// signed out), or the deployment has no signalling store (a developer's
  /// own machine). Optional: without it the refusal goes to onError. With
  /// remote control always on these are expected states, said quietly.
  onRefused?: (message: string, why: "no_plan" | "not_signed_in" | "not_configured") => void;
  /// Whether a device has ever paired with this console, and the moment one
  /// does — for the slow idle poll (pollDelayFor). Optional: absent reads as
  /// paired, the faster cadence.
  everPaired?: () => boolean;
  onPaired?: () => void;
  /// Whether the pairing code is on screen right now.
  pairingShown?: () => boolean;
  createPeer?: () => RTCPeerConnection;
  now?: () => number;
  storage?: KeyValueStorage | null;
}

interface RemotePeer {
  pc: RTCPeerConnection;
  channel: RTCDataChannel | null;
  /// The nonce this console challenged with, kept until the proof arrives.
  nonce: string;
  authenticated: boolean;
  /// Cleared on a successful handshake; fires a refusal otherwise.
  authTimer: ReturnType<typeof setTimeout> | null;
  /// Bounds the whole negotiation, from the knock to the proof. See
  /// NEGOTIATE_TIMEOUT_MS.
  negotiateTimer: ReturnType<typeof setTimeout> | null;
  /// Last snapshot written, so an unchanged console costs nothing. Same trick
  /// the listener caption push uses, and it matters more here: a standby
  /// console with nobody speaking is byte-identical twice a second forever.
  sentSnapshot?: string;
  /// When that last snapshot went out. The dedupe above has a floor
  /// (SNAPSHOT_HEARTBEAT_MS): a device must be able to tell a console with
  /// nothing to report from one that has gone away.
  sentSnapshotAtMs?: number;
  lastLevel?: number;
}

/// An offer, and when it was first turned away for want of a slot (see
/// RemoteControl.deferred).
type DeferredOffer = PendingOffer & { heldSinceMs?: number };

/// A snapshot as sent, and as the string the per-device dedupe compares.
interface BuiltSnapshot {
  snapshot: Omit<RemoteSnapshot, "t" | "atMs">;
  payload: string;
}

export class RemoteControl {
  private readonly deps: RemoteControlDeps;
  private readonly peers = new Map<string, RemotePeer>();
  private polling = false;
  private planWarned = false;
  private roomCode: string | null = null;
  private hostSecret: string | null = null;
  private snapshotTimer: ReturnType<typeof setInterval> | null = null;
  private levelTimer: ReturnType<typeof setInterval> | null = null;
  /// When this console last had an authenticated remote, for the poll backoff.
  private lastSeenMs: number;
  /// Offers that arrived while every negotiating slot was taken. The pull
  /// CONSUMES offers from the store, so one that is turned away here is gone
  /// for good unless it is kept — and the device that sent it would sit out
  /// its whole answer window for nothing. Retried on the next poll, and
  /// dropped once older than that window, when the device has given up on it.
  private deferred: DeferredOffer[] = [];
  /// Ends the poll loop's current wait early (see nudge).
  private wake: (() => void) | null = null;

  constructor(deps: RemoteControlDeps) {
    this.deps = deps;
    this.lastSeenMs = deps.now?.() ?? Date.now();
  }

  get room(): string | null {
    return this.roomCode;
  }

  /// Devices that have proved themselves. The count the booth sees.
  get connectedCount(): number {
    let n = 0;
    for (const peer of this.peers.values()) if (peer.authenticated) n++;
    return n;
  }

  start(): void {
    if (this.roomCode) return;
    this.roomCode = this.deps.pairing().room;
    this.hostSecret = this.hostSecretFor(this.roomCode);
    this.polling = true;
    void this.pollLoop();
    // Both timers run for the room's whole life rather than being started on
    // the first connection: they are no-ops with nobody connected (the loops
    // below return immediately), and starting them here means there is exactly
    // one place they are created and one place they are cleared.
    this.snapshotTimer = setInterval(() => this.pushSnapshots(), SNAPSHOT_MS);
    this.levelTimer = setInterval(() => this.pushLevels(), LEVEL_MS);
    this.deps.onChange();
  }

  /// Unconditional, safe from any path, never throws — the same contract
  /// listenerBroadcast.stop() holds to.
  stop(): void {
    const room = this.roomCode;
    const secret = this.hostSecret;
    this.polling = false;
    this.wake?.();
    this.roomCode = null;
    this.hostSecret = null;
    if (this.snapshotTimer !== null) clearInterval(this.snapshotTimer);
    if (this.levelTimer !== null) clearInterval(this.levelTimer);
    this.snapshotTimer = null;
    this.levelTimer = null;
    for (const peer of this.peers.values()) this.closePeer(peer);
    this.peers.clear();
    this.deferred = [];
    this.releaseClaim(room, secret);
    this.deps.onChange();
  }

  /// Every device off, at once — the other half of "Unpair all devices".
  ///
  /// Rotating the key alone only stops the NEXT handshake: a device already
  /// proved stays proved, and an operator who unpaired because the code had
  /// been seen by the wrong person would still have that person able to end
  /// the service. Each device is told why before it goes, so it drops its
  /// stored pairing and shows the pairing panel instead of retrying.
  unpairAll(): void {
    const why = "This console unpaired its devices. Scan the new pairing code at the desk.";
    for (const [peer, entry] of [...this.peers]) {
      this.send(entry, { t: "denied", why });
      this.dropPeer(peer, "unpaired at the console");
    }
    this.deps.onChange();
  }

  private closePeer(peer: RemotePeer): void {
    if (peer.authTimer !== null) clearTimeout(peer.authTimer);
    if (peer.negotiateTimer !== null) clearTimeout(peer.negotiateTimer);
    peer.authTimer = null;
    peer.negotiateTimer = null;
    const pc = peer.pc;
    const channel = peer.channel;
    const closePc = (): void => {
      try {
        pc.close();
      } catch {
        /* already gone */
      }
    };
    // Nothing queued, or nothing to queue it on: no reason to wait.
    if (!channel || channel.readyState !== "open") {
      closePc();
      return;
    }
    // The channel first, so whatever was just sent (a refusal, above all)
    // reaches the device; the connection once it has, or at the ceiling.
    const ceiling = setTimeout(closePc, FAREWELL_MS);
    channel.onclose = () => {
      clearTimeout(ceiling);
      closePc();
    };
    try {
      channel.close();
    } catch {
      clearTimeout(ceiling);
      closePc();
    }
  }

  private hostSecretFor(room: string): string {
    const storage = this.deps.storage === undefined ? browserStorage() : this.deps.storage;
    const key = HOST_SECRET_PREFIX + room;
    try {
      const kept = storage?.getItem(key);
      if (kept && isValidHostSecret(kept)) return kept;
    } catch {
      /* unreadable storage — mint below */
    }
    const secret = generateHostSecret();
    try {
      storage?.setItem(key, secret);
    } catch {
      console.warn("[remote] could not remember the control room secret");
    }
    return secret;
  }

  private releaseClaim(room: string | null, secret: string | null): void {
    if (!room || !secret) return;
    try {
      void this.deps.signal.releaseRoom(room, secret).catch((e: unknown) => {
        console.warn(`[remote] could not release control room ${room}: ${String(e)}`);
      });
    } catch {
      /* stop() never throws */
    }
  }

  private pollDelay(): number {
    return pollDelayFor({
      connected: this.connectedCount,
      live: this.deps.isLive(),
      idleForMs: (this.deps.now?.() ?? Date.now()) - this.lastSeenMs,
      everPaired: this.deps.everPaired?.() ?? true,
      pairingShown: this.deps.pairingShown?.() ?? false,
    });
  }

  /// Poll now rather than at the end of the current wait: the pairing code
  /// has just come on screen, and a device about to scan it should not sit
  /// out a thirty-second wait the console chose while nobody could pair.
  nudge(): void {
    this.wake?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
      this.wake = () => {
        this.wake = null;
        done();
      };
    });
  }

  private async pollLoop(): Promise<void> {
    const room = this.roomCode;
    if (!room || !this.hostSecret) return;
    // The early claim, so a code somebody else holds is reported before anyone
    // tries to pair against it. A failure other than "taken" lets the loop go
    // ahead: every pull-offers claims an unclaimed room itself (api/signal.ts,
    // checkHost), and a store blip must not be the reason the booth's iPad
    // stops working.
    try {
      await this.deps.signal.claimRoom(room, this.hostSecret);
    } catch (e) {
      // Stopped while the claim was in flight: whatever it says is about a
      // room this instance no longer runs, and acting on it would stop — or
      // replace — whatever the owner has started since.
      if (this.roomCode !== room) return;
      if (e instanceof SignalError && e.code === "room_taken") {
        this.roomTaken(room);
        return;
      }
      if (e instanceof SignalError && (e.code === "no_plan" || e.code === "not_signed_in")) {
        this.refused(e.code);
        return;
      }
    }
    while (this.polling) {
      const current = this.roomCode;
      if (!current) break;
      try {
        const offers = [
          ...this.deferred.splice(0),
          ...(await this.deps.signal.pullOffers(current, this.hostSecret ?? undefined)),
        ];
        this.planWarned = false;
        for (const offer of offers) this.acceptOffer(offer);
      } catch (e) {
        if (this.roomCode !== current) return; // stopped mid-request; see above
        if (e instanceof SignalError && e.code === "not_configured") {
          const message = "remote control needs the signalling store — stopping";
          if (this.deps.onRefused) this.deps.onRefused(message, "not_configured");
          else this.deps.onError(message);
          this.stop();
          this.deps.onStopped?.("not_configured");
          return;
        }
        if (e instanceof SignalError && e.code === "not_host") {
          this.roomTaken(current);
          return;
        }
        // The periodic plan re-check said no. A remote already paired keeps
        // working (peer-to-peer) for the rest of the event; only pairing a new
        // one waits for a plan. With none paired, the room is given up.
        if (e instanceof SignalError && e.code === "no_plan") {
          if (this.peers.size === 0) {
            this.refused(e.code);
            return;
          }
          if (!this.planWarned) {
            this.planWarned = true;
            this.deps.onError("remote control: the plan has ended — paired remotes keep working, new ones cannot pair");
          }
          await new Promise((r) => setTimeout(r, REFUSED_POLL_MS));
          continue;
        }
        // A stale sign-in refreshes on its own; a paired remote's channel is
        // peer-to-peer and unaffected meanwhile. Falls through to the quiet
        // retry below.
        // Everything else is transient by assumption. A remote already
        // connected is unaffected — its channel is peer-to-peer — so retrying
        // quietly beats a line in the log every two seconds.
        console.warn(`[remote] control signalling failed: ${String(e)}`);
      }
      await this.sleep(this.pollDelay());
    }
  }

  /// The owner decides what happens next (see onStopped). The store mints a
  /// fresh room and reopens on it, which is why the line says to re-pair
  /// rather than how to get this room back: no button at this desk can.
  private roomTaken(room: string): void {
    this.deps.onError(
      `remote control room ${room} is held by another console — a new one was ` +
        `opened; pair devices again from Settings → Remote control`,
    );
    this.stop();
    this.deps.onStopped?.("room_taken");
  }

  /// The server will not open a room for this organization (no plan, or
  /// signed out). Retrying or minting a new code would be refused the same way,
  /// so the owner is told to stop rather than to reopen.
  private refused(code: "no_plan" | "not_signed_in"): void {
    const message =
      code === "no_plan"
        ? billingEnabled()
          ? "remote control needs an active plan — choose one under Account"
          : "remote control: this sign-in cannot open a room right now — check the organization under Account"
        : "remote control: signed out — sign in again to pair devices";
    if (this.deps.onRefused) this.deps.onRefused(message, code);
    else this.deps.onError(message);
    this.stop();
    this.deps.onStopped?.("no_plan");
  }

  /// A peer knocked. Reserve its slot synchronously — before any await — for
  /// the reason listenerBroadcast documents at length: a cap tested against a
  /// map that is only written after an await is not a cap.
  private acceptOffer(offer: DeferredOffer): void {
    // Not a remote. This room is only ever published to remotes, so an offer
    // without the role is a stray or a probe; it is dropped without ceremony
    // rather than being handed an audio feed it did not ask for.
    if (offer.role !== "remote") return;
    if (this.peers.has(offer.peer)) return; // a retry of one already in flight
    // A deferred offer past its device's answer window is answered to nobody:
    // the device has moved on to a fresh offer, and this one would only hold a
    // negotiating slot that a live attempt needs.
    const now = this.deps.now?.() ?? Date.now();
    if (offer.heldSinceMs !== undefined && now - offer.heldSinceMs >= OFFER_PATIENCE_MS) return;
    if (this.connectedCount >= MAX_REMOTES) {
      this.deps.onError(`remote limit reached (${MAX_REMOTES}) — a device was refused`);
      return;
    }
    let pending = 0;
    for (const peer of this.peers.values()) if (!peer.authenticated) pending++;
    if (pending >= MAX_PENDING) {
      const since = offer.heldSinceMs ?? now;
      if (now - since < OFFER_PATIENCE_MS && !this.deferred.some((o) => o.peer === offer.peer)) {
        this.deferred.push({ ...offer, heldSinceMs: since });
      }
      return;
    }

    const pc = this.deps.createPeer?.() ?? new RTCPeerConnection({ iceServers: REMOTE_ICE_SERVERS });
    const entry: RemotePeer = {
      pc,
      channel: null,
      nonce: generateNonce(),
      authenticated: false,
      authTimer: null,
      negotiateTimer: null,
    };
    this.peers.set(offer.peer, entry);
    entry.negotiateTimer = setTimeout(() => {
      if (!entry.authenticated) this.dropPeer(offer.peer, "did not finish connecting");
    }, NEGOTIATE_TIMEOUT_MS);

    // The REMOTE opens the channel: an answerer cannot add a data section the
    // offer did not carry, so anything this side created would never be
    // negotiated at all.
    pc.ondatachannel = (event) => {
      if (event.channel.label !== REMOTE_CHANNEL) return;
      const live = this.peers.get(offer.peer);
      if (!live || live.pc !== pc) return; // dropped while negotiating
      live.channel = event.channel;
      event.channel.onopen = () => this.challenge(offer.peer);
      event.channel.onmessage = (message) => this.onMessage(offer.peer, message.data);
      // An already-open channel never fires onopen. Whether that happens
      // depends on how the browser interleaves the answer and the channel's
      // negotiation, and a handshake that only starts sometimes is worse than
      // one that starts twice — challenge() is idempotent on the same nonce.
      if (event.channel.readyState === "open") this.challenge(offer.peer);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this.dropPeer(offer.peer, "connection lost");
      }
      this.deps.onChange();
    };

    void this.answer(offer, pc).catch((e: unknown) => {
      this.dropPeer(offer.peer, `could not answer: ${String(e)}`);
    });
  }

  private async answer(offer: PendingOffer, pc: RTCPeerConnection): Promise<void> {
    const room = this.roomCode;
    if (!room) return;
    // No media at all, in either direction. A remote is a screen and some
    // buttons; giving it a track would mean a second copy of the sermon leaving
    // this laptop for no reason, and asking it for one would put a microphone
    // prompt in front of an operator holding an iPad.
    await pc.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await iceGathered(pc);
    const sdp = pc.localDescription?.sdp;
    if (!sdp) throw new Error("no local description after createAnswer");
    // stop(), or a drop, may have run while ICE gathered.
    const live = this.peers.get(offer.peer);
    if (!live || live.pc !== pc) return;
    await this.deps.signal.sendAnswer(room, offer.peer, sdp, this.hostSecret ?? undefined);
  }

  /// The challenge, sent the instant the channel opens and before this console
  /// has said anything at all about the service.
  private challenge(peer: string): void {
    const entry = this.peers.get(peer);
    if (!entry || entry.authenticated || entry.authTimer !== null) return;
    this.send(entry, { t: "hello", v: REMOTE_PROTOCOL_VERSION, nonce: entry.nonce });
    entry.authTimer = setTimeout(() => {
      // Not an error line: a device that cannot prove itself is usually one
      // paired against a key that has since been rotated, and the operator
      // reads that on the iPad, which is where they are looking.
      this.dropPeer(peer, "did not prove its pairing");
    }, AUTH_TIMEOUT_MS);
  }

  private onMessage(peer: string, raw: unknown): void {
    const entry = this.peers.get(peer);
    if (!entry) return;
    const message = parseRemoteMessage(raw);
    if (!message) {
      // A paired device does not send malformed messages, so this is either a
      // version older than the parser or somebody poking the channel. Neither
      // is worth a line in the operator's log.
      console.warn("[remote] unreadable message");
      return;
    }
    if (message.t === "auth") {
      void this.verify(peer, message.nonce, message.proof);
      return;
    }
    // Commands before the handshake are refused, silently and without an ack:
    // an unauthenticated peer learns nothing about this console, including
    // whether a command it invented would have been valid.
    if (!entry.authenticated) return;
    this.applyCommand(peer, message.id, message.cmd);
  }

  private async verify(peer: string, remoteNonce: string, proof: string): Promise<void> {
    const entry = this.peers.get(peer);
    if (!entry || entry.authenticated) return;
    const { key } = this.deps.pairing();
    let expected: string;
    let mine: string;
    try {
      expected = await proofFor(key, "remote", entry.nonce, remoteNonce);
      // The console's own proof, so the device knows whose console it is
      // looking at. Computed here rather than after the check so a failure of
      // crypto.subtle refuses the handshake instead of half-completing it.
      mine = await proofFor(key, "console", entry.nonce, remoteNonce);
    } catch (e) {
      this.dropPeer(peer, `could not verify a device: ${String(e)}`);
      return;
    }
    // The peer may have gone while the two HMACs were computed.
    const live = this.peers.get(peer);
    if (!live || live !== entry) return;
    if (!sameProof(expected, proof)) {
      this.send(entry, {
        t: "denied",
        why: "This device is not paired with the console. Scan the pairing code again.",
      });
      this.dropPeer(peer, "presented a key this console does not accept");
      return;
    }
    if (entry.authTimer !== null) clearTimeout(entry.authTimer);
    if (entry.negotiateTimer !== null) clearTimeout(entry.negotiateTimer);
    entry.authTimer = null;
    entry.negotiateTimer = null;
    entry.authenticated = true;
    this.lastSeenMs = this.deps.now?.() ?? Date.now();
    this.deps.onPaired?.();
    this.send(entry, { t: "welcome", proof: mine, console: this.deps.name() });
    this.deps.onEvent(`remote: a device connected (${this.connectedCount} now)`);
    // Straight away, rather than on the next tick: the surface is blank until
    // the first snapshot lands, and half a second of blank on a control surface
    // reads as a device that did not connect.
    const built = this.buildSnapshot();
    if (built) this.pushTo(entry, built);
    this.deps.onChange();
  }

  /// One command, applied and written down.
  ///
  /// EVERY command is logged in the operator's own event log, whether it
  /// succeeded or not, and that is not an audit-trail nicety: the booth must
  /// never be left wondering why the session ended, or why the gate moved.
  /// Somebody standing at the desk has to be able to read what the iPad did.
  private applyCommand(peer: string, id: number, cmd: RemoteCommand): void {
    let why: string | null;
    try {
      why = this.deps.apply(cmd);
    } catch (e) {
      // A throwing handler is a console bug, not a bad command. Contained
      // here so it cannot take the poll loop or the other devices with it.
      why = String(e);
    }
    this.deps.onEvent(
      why === null
        ? `remote: ${describeCommand(cmd)}`
        : `remote: ${describeCommand(cmd)} refused — ${why}`,
    );
    const entry = this.peers.get(peer);
    if (entry) this.send(entry, { t: "ack", id, ok: why === null, ...(why ? { why } : {}) });
    this.deps.onChange();
  }

  private dropPeer(peer: string, why: string): void {
    const entry = this.peers.get(peer);
    if (!entry) return;
    this.peers.delete(peer);
    const wasAuthenticated = entry.authenticated;
    this.closePeer(entry);
    // Only a device that had actually connected is worth a line. An
    // unauthenticated peer failing is noise — and on a room somebody is
    // probing, a very great deal of noise in the log the operator reads.
    if (wasAuthenticated) {
      this.deps.onEvent(`remote: a device disconnected — ${why} (${this.connectedCount} left)`);
      this.lastSeenMs = this.deps.now?.() ?? Date.now();
      this.deps.onChange();
    }
  }

  private pushSnapshots(): void {
    const targets = [...this.peers.values()].filter((entry) => entry.authenticated);
    if (targets.length === 0) return;
    // Built and serialized ONCE per tick, however many devices are watching:
    // this runs twice a second on the laptop that is also carrying the capture
    // and the engine sockets.
    const built = this.buildSnapshot();
    if (!built) return;
    for (const entry of targets) this.pushTo(entry, built);
  }

  /// The snapshot as an object and as the string the dedupe compares, or null
  /// when it could not be built. A snapshot that cannot be built must never
  /// reach the service: the device sees a stale surface and its own "not
  /// updating" warning, which is the honest outcome.
  private buildSnapshot(): BuiltSnapshot | null {
    try {
      const snapshot = this.deps.snapshot();
      return { snapshot, payload: JSON.stringify(snapshot) };
    } catch (e) {
      console.warn(`[remote] snapshot failed: ${String(e)}`);
      return null;
    }
  }

  /// One device's snapshot. Skipped when nothing has changed — the steady state
  /// of a console in standby, and of one between utterances mid-service — but
  /// never skipped for longer than the heartbeat.
  ///
  /// The clock is left OUT of the comparison and stamped after it, so a console
  /// whose state has not changed does not push a fresh snapshot twice a second
  /// purely because time passed. The remote runs its own elapsed clock off
  /// `elapsedMs` for exactly this reason.
  private pushTo(entry: RemotePeer, built: BuiltSnapshot): void {
    const now = this.deps.now?.() ?? Date.now();
    const due = now - (entry.sentSnapshotAtMs ?? 0) >= SNAPSHOT_HEARTBEAT_MS;
    if (built.payload === entry.sentSnapshot && !due) return;
    entry.sentSnapshot = built.payload;
    entry.sentSnapshotAtMs = now;
    this.send(entry, { t: "snap", atMs: now, ...built.snapshot });
  }

  private pushLevels(): void {
    if (this.peers.size === 0) return;
    let db: number | null;
    try {
      db = this.deps.level();
    } catch {
      return;
    }

    // Rounded to a tenth, and skipped when unchanged: the meter reads 60 times
    // a second on the console and a tenth of a dB is well under what a
    // segmented meter can draw, so this is the resolution at which the message
    // still carries information.
    // Clear a previously lit meter once when measurement stops. An empty
    // well is the remote’s dash, never 0 dBFS (full scale).
    const rounded = db === null ? DBFS_FLOOR : Math.round(db * 10) / 10;
    for (const entry of this.peers.values()) {
      if (!entry.authenticated) continue;
      if (db === null && entry.lastLevel === undefined) continue;
      if (entry.lastLevel === rounded) continue;
      entry.lastLevel = rounded;
      this.send(entry, { t: "lvl", db: rounded });
    }
  }

  /// Per-peer and individually contained, like every send in the listener path.
  /// A device whose channel closed under us must not cost the others their
  /// surface, and none of this may reach the session.
  private send(entry: RemotePeer, message: object): void {
    const channel = entry.channel;
    if (!channel || channel.readyState !== "open") return;
    try {
      channel.send(JSON.stringify(message));
    } catch (e) {
      console.warn(`[remote] send failed: ${String(e)}`);
    }
  }
}
