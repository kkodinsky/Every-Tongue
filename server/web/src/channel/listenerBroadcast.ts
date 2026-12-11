/// Serves the console's translated audio to listeners' phones over WebRTC.
///
/// STRICTLY ADDITIVE. Everything here reads from a tap off OutputRouter and
/// touches nothing else — not capture, not the engine, not the house output
/// graph. If every line of this file fails, the headset feed is unaffected.
/// That is the design constraint, not an aspiration: this product's defining
/// failure is silence nobody notices, and listener streaming must never be able
/// to cause it.
///
/// Isolation is behavioural rather than spatial. The fan-out cannot live in
/// another browser tab — a MediaStream cannot be transferred across one — so
/// instead: every per-peer operation is individually contained, the listener
/// count is hard-capped, and stop() is unconditional.
///
/// One RTCPeerConnection per listener (a mesh, not an SFU). At the ~30 listeners
/// this targets that is roughly 1 Mbps upstream and 30 Opus encoders, which
/// WebRTC runs off the main thread.
import { billingEnabled, CONTACT_EMAIL } from "../lib/site";
import {
  generateHostSecret,
  generateRoomCode,
  isValidHostSecret,
  normalizeRoomCode,
  SignalError,
  type PendingOffer,
  type RoomFeed,
  type SignalClient,
} from "../lib/signaling";
import { iceGathered } from "../lib/signaling";
import type { CaptionLine } from "../lib/captionBuffer";
import {
  buildCaptionMessages,
  buildResyncMessages,
  MAX_CAPTION_CHUNK_BYTES,
  type CaptionSyncCursor,
} from "../lib/captionSync";
import type { KeyValueStorage } from "../lib/settings";

/// Name of the data channel a phone opens to read along. The PHONE opens it,
/// never this side: an answerer cannot add a media or data section the offer
/// did not carry, so a console-created channel would never be negotiated.
export const CAPTION_CHANNEL = "captions";

/// Direct connections first, always. When the deployment has a relay (TURN)
/// configured, its servers are added on top once the room is claimed (see
/// pollLoop): guest wifi that isolates clients, and phones on cellular, cannot
/// reach the laptop any other way, and those are the norm at hotels and
/// conference venues. ICE still prefers the direct path where one exists, so a
/// church network that works today never touches the relay.
export const LISTENER_ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];

/// Past this the mesh is the wrong architecture and an SFU is needed. Refused
/// loudly rather than degrading for everyone already connected.
export const MAX_LISTENERS = 40;

/// What the console sends in place of an SDP answer to a phone it is refusing
/// because the room is full. Without it the phone waited out its whole answer
/// window and then said "this hasn't started yet" in a room that was plainly
/// running. Not an SDP, so no phone can mistake it for one; the server only
/// checks that an answer is a non-empty string.
export const ROOM_FULL_ANSWER = "x-every-tongue:room-full";

/// Minimum gap between accepted `{ resync: true }` requests from the same peer,
/// so a looping or misbehaving phone cannot force a full transcript resend
/// every second.
export const RESYNC_COOLDOWN_MS = 5_000;

/// How long a joining phone may hold a listener slot without connecting.
const CONNECT_TIMEOUT_MS = 45_000;

const POLL_MS = 1000;
/// How often a room whose plan re-check was refused asks again (each ask is a
/// plan lookup): slow, since it only matters once someone buys a plan.
const REFUSED_POLL_MS = 30_000;
const RELAY_RETRY_MS = 60_000;
const RELAY_REFRESH_MS = 4 * 3600_000;
/// Re-publish the language list this often even when it hasn't changed, so it
/// outlives the room TTL for as long as the console is actually running.
const FEED_REPUBLISH_MS = 60_000;
/// Where this console keeps the secret it claimed a PERMANENT room code with,
/// keyed by the code. A console that crashes mid-service and is reopened
/// presents the same secret and takes its own room straight back — without this
/// it would be told its printed code is "held by another console" for the three
/// minutes until the old claim expired, which is exactly the moment nobody can
/// wait. Random codes are never written here (see start).
const HOST_SECRET_PREFIX = "clt.roomHost.";

/// The browser's localStorage, when there is one this page may touch. Safari
/// in private mode and some embedded contexts throw on access; a console with
/// no storage still opens its room, it just mints a fresh secret each time.
function browserStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export interface ListenerFeed {
  /// Language code the listener asks for, e.g. "en".
  language: string;
  stream: MediaStream;
}

export interface ListenerBroadcastDeps {
  signal: SignalClient;
  /// The feeds currently available, one per enabled language slot. Resolved
  /// lazily so the room can open before the first utterance has been spoken.
  ///
  /// The CONFIGURED slots only. On-demand feeds are deliberately not in here:
  /// resolving a feed waits on its playback graph, and a feed that is still
  /// connecting would make this call — which every join goes through — block on
  /// somebody else's language.
  feeds: () => Promise<ListenerFeed[]>;
  /// Get a feed for a language the slots do not cover, starting one if the
  /// console is willing. Null when it is not: an unknown language, or the
  /// operator's on-demand ceiling already full.
  ///
  /// Optional, so a caller that has not adopted on-demand feeds (and every
  /// existing test) behaves exactly as before — the request simply finds no
  /// resolver and is refused.
  ///
  /// May take SECONDS: it is a fresh Gemini session. Only ever awaited on the
  /// per-peer join path, never on the poll loop.
  startFeed?: (language: string) => Promise<ListenerFeed | null>;
  /// Called once per poll tick, for whoever needs a clock tied to the room
  /// being open — the on-demand sweep, which has to know how long a feed has
  /// had no listeners. Wrapped so a throwing callback cannot stop the loop.
  onTick?: () => void;
  /// The caption lines currently on air in one language, for phones reading
  /// along instead of listening. Same shape the console's own caption pane
  /// renders, so a line reads identically in the booth and in a pew.
  captions: (language: string) => CaptionLine[];
  /// Optional per-feed session id (e.g. `CaptionBuffer.sessionId`), so phones
  /// detect when an individual feed (such as an on-demand language) restarts
  /// from line id 0 while the room stays open.
  captionSessionId?: (language: string) => string | undefined;
  /// The languages this console is broadcasting, for the phone's picker.
  ///
  /// SYNCHRONOUS, deliberately, and NOT derived from feeds(): resolving a feed
  /// waits on the engine's playback graph (Gemini's does not settle until its
  /// socket connects), and awaiting that on the poll loop would stop the
  /// console pulling offers — nobody could join while the engine was still
  /// connecting. A language is known from the slot the moment it is configured,
  /// long before there is any audio to tap.
  languages: () => RoomFeed[];
  onChange: () => void;
  onError: (message: string) => void;
  /// The server will not open a room for this organization (no plan, or
  /// signed out), or the deployment opens none (no signalling store, or new
  /// rooms switched off). Optional: without it the refusal goes to onError
  /// like any other fault. The console's phones are always on, so for it this is an
  /// expected state, said quietly (store.startListeners).
  onRefused?: (message: string) => void;
  /// A listener pressed "Can't hear?" (listen.ts). Called at most once per
  /// phone per CANT_HEAR_REPEAT_MS, with the language that phone is on.
  onCantHear?: (language: string) => void;
  createPeer?: () => RTCPeerConnection;
  now?: () => number;
  /// Where the per-room host secret is kept between console restarts. Defaults
  /// to the browser's localStorage; injected by tests.
  storage?: KeyValueStorage | null;
  /// The signed-in account's access token, when there is one. The relay is
  /// only handed to a signed-in console; without a token it is not asked for.
  relayAuth?: () => string | null;
  /// Records a PERMANENT code as this organization's once the room is held
  /// (store.bindRoomCode), so the server knows whose it is from the first
  /// session that uses it. Never asked for a random code. Unawaited and
  /// best-effort: the room is open either way.
  bindCode?: (room: string, host: string) => Promise<unknown>;
}

/// How long one phone's "can't hear" stays on the console, and how soon the
/// same phone may say it again. A report is a reading of a moment: it must
/// fall off by itself once it is stale, and one impatient thumb must not be
/// able to fill the event log.
export const CANT_HEAR_WINDOW_MS = 120_000;
export const CANT_HEAR_REPEAT_MS = 30_000;

export interface ListenerInfo {
  peer: string;
  language: string;
  state: RTCPeerConnectionState;
}

export class ListenerBroadcast {
  private readonly deps: ListenerBroadcastDeps;
  /// `captions` is the phone's data channel once it opens, and `sentCaptions`
  /// is the cursor of what was last written to it, so unchanged ticks cost
  /// nothing and live updates send only incremental diffs.
  private readonly peers = new Map<
    string,
    {
      pc: RTCPeerConnection;
      language: string;
      captions?: RTCDataChannel;
      sentCaptions?: CaptionSyncCursor;
      sentSessionId?: string;
      /// Set when the phone asks for a resync; cleared once served. Undefined
      /// value with `resyncPending: true` requests a full chunked sync.
      resyncPending?: boolean;
      resyncFromId?: number;
      /// When this phone's last resync request was accepted (cooldown guard).
      lastResyncAtMs?: number;
      /// Reached `connected` at least once (see CONNECT_TIMEOUT_MS).
      everConnected?: boolean;
      /// When this phone last said it could not hear.
      cantHearAtMs?: number;
    }
  >();
  /// Unique id for this console session's caption stream. Included on every
  /// caption frame so phones reliably clear prior lines after a console reload
  /// or room restart without guessing from opening text.
  private captionSessionId = generateHostSecret();
  private polling = false;
  private roomCode: string | null = null;
  /// The secret this console holds its room with (api/signal.ts, claim-room).
  /// Presented on every console-side call; never handed to a phone.
  private hostSecret: string | null = null;
  /// Relay servers for this room, when the deployment offers them; null means
  /// direct connections only.
  private relay: RTCIceServer[] | null = null;
  private relayAskedAt = Number.NEGATIVE_INFINITY;
  private relayAsking = false;
  /// Last language list successfully published, and when — so an unchanged list
  /// costs one request a minute rather than one a second.
  private publishedFeeds: string | null = null;
  private publishedAt = 0;

  constructor(deps: ListenerBroadcastDeps) {
    this.deps = deps;
  }

  get room(): string | null {
    return this.roomCode;
  }

  get listenerCount(): number {
    return this.peers.size;
  }

  get listeners(): ListenerInfo[] {
    return [...this.peers.entries()].map(([peer, entry]) => ({
      peer,
      language: entry.language,
      state: entry.pc.connectionState,
    }));
  }

  /// `preferred` is the church's own permanent code, when it has set one — the
  /// thing that makes a printed QR possible, because the code on the sign has
  /// to be the code this session opens. Anything that isn't a valid code (or
  /// nothing at all) falls back to a fresh random room, which is how every
  /// console without a permanent code keeps behaving.
  start(preferred?: string | null): string {
    if (this.roomCode) return this.roomCode;
    const permanent = preferred ? normalizeRoomCode(preferred) : null;
    this.roomCode = permanent ?? generateRoomCode();
    // Only a permanent code's secret is worth remembering: it is the one a
    // restarted console has to present again to take its own room back. A
    // random code is never reopened, so a secret kept for it would be one more
    // localStorage entry per service, forever — minted here and forgotten.
    this.hostSecret = permanent ? this.hostSecretFor(permanent) : generateHostSecret();
    this.captionSessionId = generateHostSecret();
    this.permanent = permanent !== null;
    this.polling = true;
    void this.pollLoop();
    this.deps.onChange();
    return this.roomCode;
  }

  /// The secret this console uses for the permanent code `room`: the one it
  /// used last time, or a fresh one, remembered for next time. Per code, not
  /// per console, because two churches' consoles on one laptop are two rooms.
  private hostSecretFor(room: string): string {
    return roomHostSecret(room, this.deps.storage);
  }

  /// Holds the room before the first poll. False when this console may not:
  /// another console holds the code, which on a permanent code the operator
  /// has to resolve by hand, so it is said plainly and the room is not opened.
  ///
  /// Any OTHER failure lets the loop go ahead. A server from before claims
  /// existed answers bad_action; a store blip is a store blip. The listener
  /// path must never be the thing that keeps a room from opening for a reason
  /// the operator cannot see or fix, so the protection is skipped rather than
  /// the service — and only briefly, because every pull-offers that presents
  /// the secret claims an unclaimed room itself (api/signal.ts). The operator
  /// is told once, in the event log, so a claim that keeps failing is a thing
  /// they can see rather than a warning in a devtools pane nobody has open.
  /// Whether the event log has already been told the sign-in needs
  /// refreshing, so a long refresh is one line rather than one per poll.
  private signInWarned = false;
  private planWarned = false;
  private boundWarned = false;
  private unconfirmedWarned = false;
  private disabledWarned = false;
  /// Whether the open room is the organization's permanent code (as opposed
  /// to a random one for this session only).
  private permanent = false;

  private async claimRoom(room: string): Promise<boolean> {
    if (!this.hostSecret) return true;
    try {
      await this.deps.signal.claimRoom(room, this.hostSecret);
      return true;
    } catch (e) {
      if (e instanceof SignalError && e.code === "room_taken") {
        this.roomTaken(room);
        return false;
      }
      if (e instanceof SignalError && e.code === "room_bound") {
        this.roomBound(room);
        return false;
      }
      if (e instanceof SignalError && (e.code === "no_plan" || e.code === "not_signed_in")) {
        this.refused(e.code);
        return false;
      }
      if (e instanceof SignalError && e.code === "signalling_disabled") {
        this.signallingDisabled();
        return false;
      }
      if (e instanceof SignalError && e.code === "binding_unconfirmed") {
        // Supabase could not say whose this code is, and the deployment asked
        // to refuse new rooms until it can. The poll below asks again.
        this.unconfirmedWarn(room);
        return true;
      }
      this.deps.onError(
        `listeners: could not claim room ${room} — running unclaimed until the next poll succeeds`,
      );
      return true;
    }
  }

  /// Somebody else holds this code — at claim time, or discovered mid-service
  /// when the server starts refusing this console's polls (a console that lost
  /// its network for longer than the claim's TTL and came back to find another
  /// in its place). Either way the room is not this console's to run.
  private roomTaken(room: string): void {
    this.deps.onError(
      `room ${room} is held by another console — pick a different permanent room code ` +
        `(Settings → Phones & QR code), or wait a few minutes for the other console's claim to lapse`,
    );
    this.stop();
  }

  /// The code is another organization's permanent code (api/signal.ts,
  /// `room_bound`). Unlike a room another console merely holds, waiting will
  /// not free it, so the operator is told the one thing that will.
  private roomBound(room: string): void {
    this.deps.onError(
      this.permanent
        ? `room code ${room} belongs to another organization, so the phone room cannot open — ` +
            "if it is your organization's own code (already on your signs, or set up under a different account), " +
            `write to ${CONTACT_EMAIL}; otherwise choose a different permanent room code (Settings → Phones & QR code)`
        : `room code ${room} belongs to another organization — switch phones off and on again for a new code`,
    );
    this.stop();
  }

  /// The server will not open a room for this organization: no plan (or the
  /// trial is over), or the sign-in has lapsed. Stated in words the operator
  /// can act on, and the room is not retried — it would be refused again.
  private refused(code: "no_plan" | "not_signed_in"): void {
    (this.deps.onRefused ?? this.deps.onError)(
      code === "no_plan"
        ? billingEnabled()
          ? "phones: this organization has no active plan, so the phone room cannot open — " +
            "choose a plan under Account (translation to the desk outputs still runs)"
          : "phones: this sign-in cannot open a phone room right now — check the organization under Account " +
            "(translation to the desk outputs still runs)"
        : "phones: signed out — sign in again to open the phone room",
    );
    this.stop();
  }

  /// The deployment has turned new phone rooms off (SIGNAL_ENABLED=false).
  /// Retrying would be refused the same way, so the room is not retried.
  private signallingDisabled(): void {
    (this.deps.onRefused ?? this.deps.onError)(
      "phones: this deployment is not opening new phone rooms right now — " +
        "translation to the desk outputs still runs",
    );
    this.stop();
  }

  /// Said once per stretch of refusals, not once per poll.
  private unconfirmedWarn(room: string): void {
    if (this.unconfirmedWarned) return;
    this.unconfirmedWarned = true;
    this.deps.onError(
      `phones: could not confirm that room code ${room} belongs to this organization, so new phones cannot join yet — ` +
        "asking again every 30 seconds",
    );
  }

  /// Unconditional, and safe to call at any time — including from an error
  /// path. Never throws.
  /// One phone reporting that it hears nothing. Always acknowledged — the
  /// phone says "told" only on this answer — but passed on to the console at
  /// most once per CANT_HEAR_REPEAT_MS per phone.
  private noteCantHear(peer: string, channel: RTCDataChannel): void {
    const entry = this.peers.get(peer);
    if (!entry) return;
    const now = this.deps.now?.() ?? Date.now();
    const fresh =
      entry.cantHearAtMs === undefined || now - entry.cantHearAtMs >= CANT_HEAR_REPEAT_MS;
    if (fresh) {
      entry.cantHearAtMs = now;
      this.deps.onCantHear?.(entry.language);
      this.deps.onChange();
    }
    try {
      channel.send(JSON.stringify({ toldDesk: true }));
    } catch {
      // The phone's link will come back on its own; nothing was promised.
    }
  }

  /// How many connected phones have said they cannot hear within the window,
  /// by language. Empty when none have.
  cantHear(nowMs: number): Map<string, number> {
    const counts = new Map<string, number>();
    for (const entry of this.peers.values()) {
      if (entry.cantHearAtMs === undefined) continue;
      if (nowMs - entry.cantHearAtMs > CANT_HEAR_WINDOW_MS) continue;
      counts.set(entry.language, (counts.get(entry.language) ?? 0) + 1);
    }
    return counts;
  }

  stop(): void {
    const room = this.roomCode;
    const secret = this.hostSecret;
    this.polling = false;
    this.roomCode = null;
    this.hostSecret = null;
    this.relay = null;
    this.relayAskedAt = Number.NEGATIVE_INFINITY;
    for (const { pc } of this.peers.values()) {
      try {
        pc.close();
      } catch {
        /* already gone */
      }
    }
    this.peers.clear();
    this.releaseClaim(room, secret);
    this.deps.onChange();
  }

  /// Hands the code back the moment the console stops, so the next console to
  /// open it — the booth laptop after the office laptop's rehearsal, a
  /// different browser holding a different secret — is not told the church's
  /// own code is somebody else's for the three minutes until this claim would
  /// have lapsed on its own.
  ///
  /// Best-effort and unawaited: stop() is synchronous, is called from error
  /// paths, and never throws, so nothing here may either. A release that fails
  /// leaves the claim to its TTL, which is exactly what happened before this
  /// existed. Sent for a random code as well — nobody will reopen one, but
  /// telling the two apart would cost a flag for the sake of one request per
  /// stop. Sent even when this console has just been told the room is not
  /// its own: the server only deletes a claim that matches, so that is a no-op.
  private releaseClaim(room: string | null, secret: string | null): void {
    if (!room || !secret) return;
    try {
      void this.deps.signal.releaseRoom(room, secret).catch((e: unknown) => {
        console.warn(`[listeners] could not release room ${room}: ${String(e)}`);
      });
    } catch {
      /* stop() never throws, whatever the signal client does */
    }
  }

  /// Whether phones that cannot reach this laptop directly can be relayed.
  get hasRelay(): boolean {
    return this.relay !== null;
  }

  /// Asks for relay credentials from the poll loop, never blocking it: phones
  /// that arrive before an answer connect directly. A miss (not signed in yet,
  /// a blip, the relay down) is asked again a minute later rather than leaving
  /// the whole event without a relay; a hit is refreshed every four hours, well
  /// inside the credentials' six, so a console left running for days keeps
  /// handing out live ones.
  private refreshRelay(room: string): void {
    if (!this.hostSecret || this.relayAsking) return;
    const auth = this.deps.relayAuth?.() ?? undefined;
    const now = this.deps.now?.() ?? Date.now();
    const every = this.relay ? RELAY_REFRESH_MS : RELAY_RETRY_MS;
    if (now - this.relayAskedAt < every) return;
    this.relayAskedAt = now;
    this.relayAsking = true;
    void this.deps.signal
      .relayServers(room, this.hostSecret, auth)
      .then((servers) => {
        if (this.roomCode !== room) return;
        const had = this.relay !== null;
        if (servers) this.relay = servers;
        if (had !== (this.relay !== null)) this.deps.onChange();
      })
      .finally(() => {
        this.relayAsking = false;
      });
  }

  private async pollLoop(): Promise<void> {
    const claimedRoom = this.roomCode;
    if (!claimedRoom || !(await this.claimRoom(claimedRoom))) return;
    // After the claim, not before: the server only binds a code to the
    // console that holds its room.
    if (this.permanent && this.hostSecret && this.polling && this.roomCode === claimedRoom) {
      try {
        // With the secret the claim was made with: it is how the server
        // knows this is the console holding the room.
        void this.deps.bindCode?.(claimedRoom, this.hostSecret)?.catch(() => undefined);
      } catch {
        /* recording the code is a courtesy to next week; the room is open */
      }
    }
    while (this.polling) {
      const room = this.roomCode;
      if (!room) break;
      this.refreshRelay(room);
      await this.publishLanguages(room);
      this.pushCaptions();
      // Contained like everything else here: the sweep decides whether to shut
      // down a phone-only feed, and a fault in it must not be able to stop the
      // console pulling offers — that would silently close the room to new
      // listeners while the headsets carried on, which is the exact class of
      // invisible failure this file is written to be incapable of.
      try {
        this.deps.onTick?.();
      } catch (e) {
        console.warn(`[listeners] tick failed: ${String(e)}`);
      }
      try {
        const offers = await this.deps.signal.pullOffers(room, this.hostSecret ?? undefined);
        this.signInWarned = false;
        this.planWarned = false;
        this.unconfirmedWarned = false;
        this.disabledWarned = false;
        for (const offer of offers) this.acceptOffer(offer);
      } catch (e) {
        if (e instanceof SignalError && e.code === "not_configured") {
          (this.deps.onRefused ?? this.deps.onError)("listener streaming needs the signalling store — stopping");
          this.stop();
          return;
        }
        if (e instanceof SignalError && e.code === "not_host") {
          this.roomTaken(room);
          return;
        }
        // The server found, at a re-check, that this code is another
        // organization's. Like a plan that ended: phones already listening
        // are connected directly and stay; the room is given up once nobody is.
        if (e instanceof SignalError && e.code === "room_bound" && this.peers.size > 0) {
          if (!this.boundWarned) {
            this.boundWarned = true;
            this.deps.onError(
              `room code ${room} belongs to another organization — phones already listening stay connected, ` +
                `but new phones cannot join. After the session, write to ${CONTACT_EMAIL} if the code is your own, ` +
                "or choose a different permanent room code (Settings → Phones & QR code)",
            );
          }
          await new Promise((r) => setTimeout(r, REFUSED_POLL_MS));
          continue;
        }
        if (e instanceof SignalError && e.code === "room_bound") {
          this.roomBound(room);
          return;
        }
        // The room's periodic plan re-check said no (the plan, pass or trial
        // ended while the console stayed open). New phones cannot join, but
        // the phones already listening are connected directly and stay: billing
        // never ends an event in the middle. Once nobody is listening, the
        // room is given up like any refused one.
        if (e instanceof SignalError && e.code === "no_plan") {
          if (this.peers.size === 0) {
            this.refused(e.code);
            return;
          }
          if (!this.planWarned) {
            this.planWarned = true;
            this.deps.onError(
              "phones: this organization's plan has ended — phones already listening stay connected, " +
                "but new phones cannot join until a plan is chosen under Account",
            );
          }
          await new Promise((r) => setTimeout(r, REFUSED_POLL_MS));
          continue;
        }
        // New rooms are off on this deployment. A room whose claim lapsed (an
        // uplink gone for longer than the claim lives) is refused the same
        // way, and its phones are connected directly: they stay, like the
        // phones of a plan that ended. With nobody listening, the room is
        // given up.
        if (e instanceof SignalError && e.code === "signalling_disabled") {
          if (this.peers.size === 0) {
            this.signallingDisabled();
            return;
          }
          if (!this.disabledWarned) {
            this.disabledWarned = true;
            this.deps.onError(
              "phones: this deployment is not opening new phone rooms right now — phones already listening stay connected, " +
                "but new phones cannot join",
            );
          }
          await new Promise((r) => setTimeout(r, REFUSED_POLL_MS));
          continue;
        }
        // Supabase cannot answer and the deployment fails closed: a passing
        // outage, so ask again at the slow pace instead of every second, which
        // would spend the congregation's shared rate-limit bucket.
        if (e instanceof SignalError && e.code === "binding_unconfirmed") {
          this.unconfirmedWarn(room);
          await new Promise((r) => setTimeout(r, REFUSED_POLL_MS));
          continue;
        }
        // A sign-in gone stale mid-service (a laptop that slept, an uplink
        // that dropped for longer than the room's claim) is the account's to
        // refresh, and it does so on its own. The phones already listening
        // are connected directly and must not be dropped while it does: say
        // so once and keep polling.
        if (e instanceof SignalError && e.code === "not_signed_in") {
          if (!this.signInWarned) {
            this.signInWarned = true;
            this.deps.onError("phones: sign-in needs refreshing — new phones cannot join until it does; listening phones are unaffected");
          }
          await new Promise((r) => setTimeout(r, POLL_MS));
          continue;
        }
        // Any other signalling failure is transient by assumption. Retrying
        // beats tearing down listeners who are already connected and fine.
        this.deps.onError(`listener signalling failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  /// Sends each reading listener the captions for the language it joined in.
  ///
  /// Rides the poll tick rather than the caption stream: deltas arrive many
  /// times a second, and a phone reading along does not need them faster than
  /// once — the audio it is replacing runs seconds behind live anyway.
  ///
  /// Per-peer and individually contained, like every other operation here. A
  /// phone whose channel has closed under it must not cost the others their
  /// captions, and none of this may reach the session: the caption pane is the
  /// last thing that should be able to interrupt a service.
  private pushCaptions(): void {
    for (const entry of this.peers.values()) {
      const channel = entry.captions;
      if (!channel || channel.readyState !== "open") continue;
      try {
        const lines = this.deps.captions(entry.language);
        const feedSessionId = this.deps.captionSessionId?.(entry.language);
        const sessionId = feedSessionId
          ? `${this.captionSessionId}:${feedSessionId}`
          : this.captionSessionId;
        const prevCursor = entry.sentSessionId === sessionId ? entry.sentCaptions : undefined;
        const { messages, cursor } = entry.resyncPending
          ? buildResyncMessages(lines, entry.resyncFromId, MAX_CAPTION_CHUNK_BYTES, sessionId)
          : buildCaptionMessages(lines, prevCursor, MAX_CAPTION_CHUNK_BYTES, sessionId);
        // Identical text is not resent: the pane is idle between utterances,
        // and a phone re-rendering the same lines every second would fight the
        // reader's own scroll position.
        for (const payload of messages) {
          channel.send(payload);
        }
        entry.sentCaptions = cursor;
        entry.sentSessionId = sessionId;
        entry.resyncPending = false;
        delete entry.resyncFromId;
      } catch (e) {
        console.warn(`[listeners] caption push failed: ${String(e)}`);
      }
    }
  }

  /// Tells the room which languages it can be joined in. Skipped when the list
  /// is unchanged and still fresh, so the steady state is one request a minute.
  ///
  /// Every failure is swallowed to a log line. A phone that cannot read the
  /// list falls back to offering every language the build knows, which is
  /// exactly where this feature started — strictly worse, never broken. It must
  /// not be able to take down a room that is already serving audio.
  private async publishLanguages(room: string): Promise<void> {
    let languages: RoomFeed[];
    try {
      languages = this.deps.languages();
    } catch {
      return; // a console mid-teardown has no languages to speak of
    }
    if (languages.length === 0) return;
    const signature = JSON.stringify(languages);
    const now = this.deps.now?.() ?? Date.now();
    const fresh = now - this.publishedAt < FEED_REPUBLISH_MS;
    if (signature === this.publishedFeeds && fresh) return;
    try {
      await this.deps.signal.publishFeeds(room, languages, this.hostSecret ?? undefined);
      this.publishedFeeds = signature;
      this.publishedAt = now;
    } catch (e) {
      // Not surfaced as an error: the join path is unaffected, and a line in
      // the log per minute would drown the events that do need reading.
      console.warn(`[listeners] could not publish languages: ${String(e)}`);
    }
  }

  /// Fire-and-forget by design: one phone on a bad network must never stall the
  /// poll loop or propagate an error into the session.
  ///
  /// The slot is reserved SYNCHRONOUSLY, before anything is awaited. A cap
  /// checked against a map that is only written after an await is no cap at all
  /// — a batch of joins all pass the check before any of them lands, which is
  /// precisely the burst it exists to bound (a full congregation joining at
  /// once). Registering the peer up front also lets stop() close a connection
  /// that is still negotiating.
  private acceptOffer(offer: PendingOffer): void {
    if (this.peers.size >= MAX_LISTENERS) {
      this.deps.onError(`listener limit reached (${MAX_LISTENERS}) — ${offer.peer.slice(0, 8)} told the room is full`);
      const room = this.roomCode;
      if (room) {
        void this.deps.signal
          .sendAnswer(room, offer.peer, ROOM_FULL_ANSWER, this.hostSecret ?? undefined)
          .catch(() => {
            /* the phone falls back to its own timeout */
          });
      }
      return;
    }
    if (this.peers.has(offer.peer)) return; // duplicate offer from a retry

    const pc = this.deps.createPeer?.() ?? new RTCPeerConnection({
        iceServers: [...LISTENER_ICE_SERVERS, ...(this.relay ?? [])],
      });
    this.peers.set(offer.peer, { pc, language: offer.lang ?? "…" });
    // The phone opens this if it wants to read along; an older one never does,
    // and then nothing here ever runs.
    pc.ondatachannel = (event) => {
      if (event.channel.label !== CAPTION_CHANNEL) return;
      const entry = this.peers.get(offer.peer);
      if (!entry || entry.pc !== pc) return; // dropped while negotiating
      entry.captions = event.channel;
      // A phone coming back from a locked screen asks to be caught up. Pushing
      // is skipped while the text is unchanged, and that skip assumes what was
      // sent arrived — so a phone that missed messages while backgrounded would
      // otherwise sit on stale words until the next time anyone spoke. Only the
      // phone knows it went away, so only the phone can ask.
      event.channel.onmessage = (message) => {
        try {
          const body = JSON.parse(String(message.data)) as Record<string, unknown>;
          if (body["cantHear"] === true) {
            this.noteCantHear(offer.peer, event.channel);
            return;
          }
          if (body["resync"] !== true) return;
          const live = this.peers.get(offer.peer);
          if (live) {
            const now = this.deps.now?.() ?? Date.now();
            if (live.lastResyncAtMs !== undefined && now - live.lastResyncAtMs < RESYNC_COOLDOWN_MS) {
              return;
            }
            live.lastResyncAtMs = now;
            delete live.sentCaptions;
            live.resyncPending = true;
            if (typeof body["fromId"] === "number") {
              live.resyncFromId = body["fromId"];
            } else {
              delete live.resyncFromId;
            }
          }
        } catch {
          // A listener cannot be trusted to send well-formed anything, and
          // there is nothing here worth failing over.
        }
      };
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        const entry = this.peers.get(offer.peer);
        if (entry && entry.pc === pc) entry.everConnected = true;
      }
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this.dropPeer(offer.peer);
      }
      this.deps.onChange();
    };

    // A slot is for a phone that connects. An offer with valid-looking SDP and
    // nobody behind it held one until ICE gave up, if it ever did — forty of
    // those, re-sent, kept a room full with only the door code (found in
    // review, 2026-11-11). A real phone connects in a few seconds; one that
    // has not by now gave up on its side long ago (listen.ts waits 25 s).
    setTimeout(() => {
      const entry = this.peers.get(offer.peer);
      // "Ever", not "now": a phone that connected and is riding out a wifi
      // blip at this instant is a listener, not an empty offer.
      if (!entry || entry.pc !== pc || entry.everConnected || pc.connectionState === "connected") return;
      this.dropPeer(offer.peer);
      this.deps.onChange();
    }, CONNECT_TIMEOUT_MS);

    void this.answer(offer, pc).catch((e: unknown) => {
      this.dropPeer(offer.peer);
      this.deps.onError(`listener ${offer.peer.slice(0, 8)} failed to join: ${String(e)}`);
    });
  }

  private async answer(offer: PendingOffer, pc: RTCPeerConnection): Promise<void> {
    const room = this.roomCode;
    if (!room) return;
    const feed = await this.resolveFeed(offer.lang);
    if (!feed) throw new Error(`no feed available for ${offer.lang ?? "this listener"}`);

    // stop() may have run, or the peer been dropped, while feeds resolved.
    const entry = this.peers.get(offer.peer);
    if (!entry || entry.pc !== pc) return;
    entry.language = feed.language;

    // The stream argument is NOT optional: addTrack(track) alone leaves the
    // track unassociated, and the receiver then gets an ontrack event with an
    // empty streams array — audio decodes, stats look healthy, and nothing ever
    // reaches the listener's speaker.
    const [track] = feed.stream.getAudioTracks();
    if (!track) throw new Error(`feed ${feed.language} carried no audio track`);
    pc.addTrack(track, feed.stream);

    await pc.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await iceGathered(pc);
    const sdp = pc.localDescription?.sdp;
    if (!sdp) throw new Error("no local description after createAnswer");
    await this.deps.signal.sendAnswer(room, offer.peer, sdp, this.hostSecret ?? undefined);
    this.deps.onChange();
  }

  /// Which feed this listener gets, starting one if that is what they asked for.
  ///
  /// The order matters and encodes who each rung is for:
  ///
  /// 1. A configured slot in the requested language — the headset feed, already
  ///    running and free. A phone always rides an existing feed rather than
  ///    causing a second session in the same language.
  /// 2. An on-demand feed: already running for another phone, or started now.
  ///    Costs money and takes seconds, so it is only ever reached by a listener
  ///    who explicitly named a language nothing is speaking.
  /// 3. No language asked for at all — an older client — takes the first slot,
  ///    the same first-feed fallback this has always had.
  ///
  /// What is NOT here any more is rung 3 applied to rung 2's misses. Until
  /// 2026-08-30 a listener who asked for a language this console had no feed for
  /// was quietly given the first one instead, on the reasoning that "some audio
  /// in the wrong language is diagnosable, silence is not". That was true while
  /// the phone had no way to say anything: it would sit on a live panel reading
  /// "You're listening in 한국어" while an English sermon played, for however
  /// long it took someone to work out why.
  ///
  /// It stopped being true when the phone gained a state for exactly this. A
  /// refusal now costs the listener the page's answer timeout and then a
  /// sentence, in their own language, telling them their language could not be
  /// started and to pick one that is running. Twenty-five seconds of an honest
  /// wait beats an hour of a confident lie — and the ordinary path does not
  /// reach here at all, because a room with no headroom does not offer the
  /// language in the first place (lib/onDemand.ts, listenerMenu).
  private async resolveFeed(language: string | undefined): Promise<ListenerFeed | null> {
    const available = await this.deps.feeds();
    const slot = language ? available.find((f) => f.language === language) : undefined;
    if (slot) return slot;
    if (language) return (await this.deps.startFeed?.(language)) ?? null;
    return available[0] ?? null;
  }

  private dropPeer(peer: string): void {
    const entry = this.peers.get(peer);
    if (!entry) return;
    this.peers.delete(peer);
    try {
      entry.pc.close();
    } catch {
      /* already gone */
    }
  }
}

/// The secret this browser presents for the permanent code `room`: the one it
/// used last time, or a fresh one, remembered for next time. The same one
/// whether the room is being opened (ListenerBroadcast) or the code is being
/// recorded as the organization's from Settings (store.bindRoomCode), so the
/// server sees one console, not two.
///
/// `remember: false` (Settings) uses the kept secret if there is one but does
/// not keep a new one: trying codes there must not leave a localStorage entry
/// per code tried, forever.
export function roomHostSecret(room: string, injected?: KeyValueStorage | null, remember = true): string {
  const storage = injected === undefined ? browserStorage() : injected;
  const key = HOST_SECRET_PREFIX + room;
  try {
    const kept = storage?.getItem(key);
    // Shape-checked against what the server accepts, so a value somebody
    // edited in devtools cannot make every claim fail with bad_host forever.
    if (kept && isValidHostSecret(kept)) return kept;
  } catch {
    /* unreadable storage — mint below */
  }
  const secret = generateHostSecret();
  if (!remember) return secret;
  try {
    storage?.setItem(key, secret);
  } catch {
    // Quota, private mode: the room still opens on this secret. It just
    // cannot be re-claimed after a crash until the old claim expires.
    console.warn("[listeners] could not remember the room secret");
  }
  return secret;
}
