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
import {
  generateRoomCode,
  normalizeRoomCode,
  SignalError,
  type PendingOffer,
  type RoomFeed,
  type SignalClient,
} from "../lib/signaling";
import { iceGathered } from "../lib/signaling";
import type { CaptionLine } from "../lib/captionBuffer";

/// Name of the data channel a phone opens to read along. The PHONE opens it,
/// never this side: an answerer cannot add a media or data section the offer
/// did not carry, so a console-created channel would never be negotiated.
export const CAPTION_CHANNEL = "captions";

/// Public STUN only, deliberately. TURN would relay media through a paid server
/// and defeat the whole design; a venue that blocks direct connections is a
/// diagnosis to surface, not a cost to absorb silently.
export const LISTENER_ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];

/// Past this the mesh is the wrong architecture and an SFU is needed. Refused
/// loudly rather than degrading for everyone already connected.
export const MAX_LISTENERS = 40;

const POLL_MS = 1000;
/// Re-publish the language list this often even when it hasn't changed, so it
/// outlives the room TTL for as long as the console is actually running.
const FEED_REPUBLISH_MS = 60_000;

export interface ListenerFeed {
  /// Language code the listener asks for, e.g. "en".
  language: string;
  stream: MediaStream;
}

export interface ListenerBroadcastDeps {
  signal: SignalClient;
  /// The feeds currently available, one per enabled language slot. Resolved
  /// lazily so the room can open before the first utterance has been spoken.
  feeds: () => Promise<ListenerFeed[]>;
  /// The caption lines currently on air in one language, for phones reading
  /// along instead of listening. Same shape the console's own caption pane
  /// renders, so a line reads identically in the booth and in a pew.
  captions: (language: string) => CaptionLine[];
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
  createPeer?: () => RTCPeerConnection;
  now?: () => number;
}

export interface ListenerInfo {
  peer: string;
  language: string;
  state: RTCPeerConnectionState;
}

export class ListenerBroadcast {
  private readonly deps: ListenerBroadcastDeps;
  /// `captions` is the phone's data channel once it opens, and `sentCaptions`
  /// the last payload written to it, so an unchanged pane costs nothing.
  private readonly peers = new Map<
    string,
    {
      pc: RTCPeerConnection;
      language: string;
      captions?: RTCDataChannel;
      sentCaptions?: string;
    }
  >();
  private polling = false;
  private roomCode: string | null = null;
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
    this.roomCode = (preferred ? normalizeRoomCode(preferred) : null) ?? generateRoomCode();
    this.polling = true;
    void this.pollLoop();
    this.deps.onChange();
    return this.roomCode;
  }

  /// Unconditional, and safe to call at any time — including from an error
  /// path. Never throws.
  stop(): void {
    this.polling = false;
    this.roomCode = null;
    for (const { pc } of this.peers.values()) {
      try {
        pc.close();
      } catch {
        /* already gone */
      }
    }
    this.peers.clear();
    this.deps.onChange();
  }

  private async pollLoop(): Promise<void> {
    while (this.polling) {
      const room = this.roomCode;
      if (!room) break;
      await this.publishLanguages(room);
      this.pushCaptions();
      try {
        const offers = await this.deps.signal.pullOffers(room);
        for (const offer of offers) this.acceptOffer(offer);
      } catch (e) {
        if (e instanceof SignalError && e.code === "not_configured") {
          this.deps.onError("listener streaming needs the signalling store — stopping");
          this.stop();
          return;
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
        const payload = JSON.stringify({ lines: this.deps.captions(entry.language) });
        // Identical text is not resent: the pane is idle between utterances,
        // and a phone re-rendering the same lines every second would fight the
        // reader's own scroll position.
        if (payload === entry.sentCaptions) continue;
        channel.send(payload);
        entry.sentCaptions = payload;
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
      await this.deps.signal.publishFeeds(room, languages);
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
      this.deps.onError(`listener limit reached (${MAX_LISTENERS}) — ${offer.peer.slice(0, 8)} refused`);
      return;
    }
    if (this.peers.has(offer.peer)) return; // duplicate offer from a retry

    const pc = this.deps.createPeer?.() ?? new RTCPeerConnection({ iceServers: LISTENER_ICE_SERVERS });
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
          if (body["resync"] !== true) return;
          const live = this.peers.get(offer.peer);
          if (live) delete live.sentCaptions;
        } catch {
          // A listener cannot be trusted to send well-formed anything, and
          // there is nothing here worth failing over.
        }
      };
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this.dropPeer(offer.peer);
      }
      this.deps.onChange();
    };

    void this.answer(offer, pc).catch((e: unknown) => {
      this.dropPeer(offer.peer);
      this.deps.onError(`listener ${offer.peer.slice(0, 8)} failed to join: ${String(e)}`);
    });
  }

  private async answer(offer: PendingOffer, pc: RTCPeerConnection): Promise<void> {
    const room = this.roomCode;
    if (!room) return;
    const available = await this.deps.feeds();
    if (available.length === 0) throw new Error("no listener feed available");
    // An older client sends no language, and a listener can ask for one that has
    // since been disabled. Falling back to the first feed beats refusing: some
    // audio in the wrong language is diagnosable, silence is not.
    const feed = available.find((f) => f.language === offer.lang) ?? available[0]!;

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
    await this.deps.signal.sendAnswer(room, offer.peer, sdp);
    this.deps.onChange();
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
