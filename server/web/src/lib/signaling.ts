/// Client for /api/signal — the thin coordination layer that lets a listener's
/// phone and the console's laptop find each other. Only SDP passes through it;
/// once the peer connection is up, audio goes direct over the venue's network
/// and never touches this server. Where a phone cannot reach the laptop
/// directly and the deployment has a TURN relay, the audio goes through
/// Cloudflare's relay instead (see relayServers).
///
/// The listener OFFERS and the console ANSWERS, not the other way round: one
/// console serves many phones, and offer-per-listener means the console never
/// has to know who is coming before they arrive.
///
/// ICE is gathered fully before the SDP is posted (no trickle), so a join costs
/// exactly two messages. On a shared LAN host candidates resolve in
/// milliseconds; the simplicity is worth more than the last few hundred ms.

/// Room codes are read aloud in a room and typed on a phone, so the alphabet
/// drops every character pair that gets confused: I/1, O/0, S/5, Z/2, U/V.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRTWXY3456789";
export const ROOM_CODE_LENGTH = 6;

/// A uniform float in [0, 1) from the platform's CSPRNG, shaped like
/// Math.random so the generators below keep their injectable `random` for
/// tests. Math.random itself is not for this: a room code is the only gate on a
/// room and a peer id names a listener to the console, and V8's xorshift128+
/// state can be recovered from a handful of outputs — a page that had seen a
/// few of either could predict the rest.
function secureRandom(): number {
  const [word] = crypto.getRandomValues(new Uint32Array(1));
  return (word ?? 0) / 0x1_0000_0000;
}

export function generateRoomCode(random: () => number = secureRandom): string {
  let code = "";
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    const index = Math.min(CODE_ALPHABET.length - 1, Math.floor(random() * CODE_ALPHABET.length));
    code += CODE_ALPHABET[index];
  }
  return code;
}

/// Accepts what an operator actually types: lowercase, padded with spaces, or
/// hyphenated. Returns null when it could not be a code at all.
export function normalizeRoomCode(input: string): string | null {
  const cleaned = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== ROOM_CODE_LENGTH) return null;
  for (const ch of cleaned) {
    if (!CODE_ALPHABET.includes(ch)) return null;
  }
  return cleaned;
}

export function isValidRoomCode(input: string): boolean {
  return normalizeRoomCode(input) !== null;
}

/// Distinguishes one listener from another within a room. Not a secret and not
/// persisted — a fresh one per join.
export function generatePeerId(random: () => number = secureRandom): string {
  return Array.from({ length: 4 }, () => Math.floor(random() * 0xffff).toString(16).padStart(4, "0")).join("");
}

/// The secret a console claims its room with: 16 random bytes as hex. Unlike a
/// room code it is never read aloud or typed, so it can be as long as it needs
/// to be unguessable, and unlike a peer id it IS a secret — it is what stops
/// somebody who has read the code off the door sign from answering a phone
/// with their own audio (see api/signal.ts). Kept by the console for a
/// PERMANENT code only (listenerBroadcast.ts), so a restarted console presents
/// the same one and re-claims its own room; a random code is never reopened,
/// so its secret is minted for the session and forgotten with it.
export function generateHostSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/// The shape the server accepts a room secret in: at least 16 random bytes as
/// hex or base64url. PAIRED with HOST_PATTERN in api/signal.ts, which cannot
/// import this (every api/ file builds alone); change both together, and the
/// test that feeds generateHostSecret through this is what catches drift.
const HOST_SECRET_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;

/// Whether a stored value can be presented as a room secret at all. The console
/// checks what it reads back from localStorage against this, so a value somebody
/// edited in devtools cannot make every claim fail with bad_host forever.
export function isValidHostSecret(value: string): boolean {
  return HOST_SECRET_PATTERN.test(value);
}

export interface PendingOffer {
  peer: string;
  sdp: string;
  /// Which language feed the listener asked for. Absent from older clients, so
  /// the console must fall back to its first feed rather than refusing.
  lang?: string;
  /// What kind of peer this is. Absent means a listener's phone — every offer
  /// before 2026-09-08 and still nearly all of them — so a missing role is
  /// never a fault. "remote" is the console's own paired control surface,
  /// which wants a data channel and no audio.
  role?: "listener" | "remote";
}

/// One language a room can be joined in, named as a congregant reads it
/// ("Estonian", never "et-EE").
///
/// `onDemand` marks a language nothing is speaking YET: the console will open a
/// session for it when someone asks, which takes a few seconds. Absent means a
/// feed is already running — the only kind of entry this list carried before
/// 2026-08-30, so an older phone reading a newer room simply treats every
/// language as live and waits out the start, and an older console publishing to
/// a newer phone offers only what it is already speaking. Neither breaks; both
/// degrade to exactly the behaviour they had.
export interface RoomFeed {
  code: string;
  name: string;
  onDemand?: boolean;
}

export class SignalError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /// Set on a 429, from the server's Retry-After: how long the caller should
    /// wait before asking again. Carried rather than re-derived so the page can
    /// treat a throttle as "not yet" instead of as a failed attempt.
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "SignalError";
  }
}

/// The wait a throttled caller owes, or null when `e` is not a throttle.
///
/// A 429 is the server saying "not now", never "no": the whole congregation
/// shares one address, so one phone being told to wait means the room is busy,
/// not that anything about THIS phone's join has failed. The listener page
/// therefore waits it out without spending a reconnect rung — the rungs are for
/// a network that is gone, and a busy minute after an access-point reboot is
/// the opposite of that. The server's own figure is used when it sent one; a
/// server that did not (an older deploy, or a proxy that ate the header) gets
/// `fallbackMs`.
///
/// Both spellings of the code are matched: the server names it "rate_limited",
/// and a 429 whose body never arrived reads as "http_429".
export function rateLimitWaitMs(e: unknown, fallbackMs: number): number | null {
  if (!(e instanceof SignalError)) return null;
  if (e.code !== "rate_limited" && e.code !== "http_429") return null;
  return e.retryAfterMs ?? fallbackMs;
}

type Fetcher = typeof fetch;

/// `fetch` is called as a method on the client, which detaches it from `window`
/// and makes the browser throw "Illegal invocation". Wrapping keeps the binding.
/// Unit tests inject a fake and so never exercise the default — this only ever
/// shows up in a real browser.
const boundFetch: Fetcher = (input, init) => fetch(input, init);

/// Longer than the server's own outside-call budget (3 s each for Supabase and
/// Cloudflare), short enough that a slow relay never holds anything up.
const RELAY_TIMEOUT_MS = 8000;
/// Longer than any healthy reply (the function's own store calls are
/// sub-second), shorter than a phone's patience.
const POST_TIMEOUT_MS = 10_000;

export class SignalClient {
  constructor(
    private readonly endpoint = "/api/signal",
    private readonly fetcher: Fetcher = boundFetch,
    /// The signed-in account's access token, for the console. Opening a room
    /// is what a plan pays for (api/signal.ts, roomAccess), so the two calls
    /// that can open one carry it. Phones and test pages have none.
    private readonly auth: () => string | null = () => null,
  ) {}

  private authField(): { auth?: string } {
    const token = this.auth();
    return token ? { auth: token } : {};
  }

  private async post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.fetcher(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      // A request that never settles would stall whichever loop awaits it —
      // the console's poll (no joins, no sweep, no error) or a phone's.
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      /* handled below */
    }
    const record = (payload ?? {}) as Record<string, unknown>;
    if (!response.ok) {
      const code = typeof record["error"] === "string" ? record["error"] : `http_${response.status}`;
      // not_configured is the one an operator can actually act on, so it keeps
      // its own message rather than being flattened into a generic failure.
      const message =
        code === "not_configured"
          ? "signalling store not configured on the server"
          : `signalling failed (${code})`;
      // Retry-After is whole seconds (RFC 9110 also allows a date, which this
      // server never sends and a phone has no business parsing).
      const retryAfter = response.status === 429 ? Number(response.headers.get("Retry-After")) : NaN;
      throw new SignalError(
        message,
        code,
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
      );
    }
    return record;
  }

  /// Console → room, once, before anything else. Holds the room under `host`
  /// so that only a console presenting the same secret may pull its offers,
  /// answer its phones, or publish its languages. Throws SignalError
  /// "room_taken" when another console already holds this code.
  async claimRoom(room: string, host: string): Promise<void> {
    await this.post({ action: "claim-room", room, host, ...this.authField() });
  }

  /// Console → room, on stop. Lets go of the claim at once so the next console
  /// to open this code (the booth laptop after the office laptop's rehearsal)
  /// is not told the code is held for the minutes until the claim would have
  /// lapsed. Only the holder's secret releases; anyone else's is a no-op.
  /// Records the permanent code `room` as `church`'s, so no other
  /// organization's console can open the room a printed sign points at
  /// (api/signal.ts `bind-room`). `inUse` is true when a session is opening
  /// the room, false when the code was only typed into Settings.
  ///
  /// "unknown" — the server could not say (no accounts on this deployment,
  /// the account service not answering) — changes nothing: the code is used
  /// as it always was, and asked about again the next time a session opens it.
  /// Throws SignalError: "room_bound" when the code is another
  /// organization's, "room_taken" when another console is using it right now
  /// or was within the last half day.
  ///
  /// "disputed": more than one organization had saved this code before codes
  /// were recorded, so it is nobody's until that is settled by hand. It opens
  /// as it always has, unprotected.
  async bindRoom(
    room: string,
    host: string,
    church: string,
    inUse: boolean,
  ): Promise<"bound" | "disputed" | "unknown"> {
    const answer = await this.post({ action: "bind-room", room, host, church, inUse, ...this.authField() });
    return answer["bound"] === true ? "bound" : answer["disputed"] === true ? "disputed" : "unknown";
  }

  async releaseRoom(room: string, host: string): Promise<void> {
    await this.post({ action: "release-room", room, host });
  }

  /// Listener → console. `lang` declares which feed the phone wants, so it
  /// receives one track instead of every language at once.
  async sendOffer(room: string, peer: string, sdp: string, lang?: string): Promise<void> {
    await this.post({ action: "offer", room, peer, sdp, ...(lang ? { lang } : {}) });
  }

  /// Remote surface → console. Its own method rather than a flag on sendOffer,
  /// because the two are different journeys that happen to share a rendezvous:
  /// a phone names a language and receives audio, a remote names nothing and
  /// receives a data channel. Keeping the listener signature untouched also
  /// keeps the path that carries the service out of this feature's way.
  async sendRemoteOffer(room: string, peer: string, sdp: string): Promise<void> {
    await this.post({ action: "offer", room, peer, sdp, role: "remote" });
  }

  /// Console → listeners. Returns and consumes everyone waiting since the last
  /// call, so a slow poll picks up a backlog rather than dropping it.
  ///
  /// `host` is the secret from claimRoom. Optional on every console-side call
  /// only so a caller that has not claimed (none in this codebase, but an older
  /// server ignores the field anyway) still type-checks; the server refuses a
  /// claimed room without it.
  async pullOffers(room: string, host?: string): Promise<PendingOffer[]> {
    const result = await this.post({
      action: "pull-offers",
      room,
      ...(host ? { host } : {}),
      ...this.authField(),
    });
    const offers = result["offers"];
    if (!Array.isArray(offers)) return [];
    return offers.flatMap((entry) => {
      const e = entry as Record<string, unknown>;
      if (typeof e["peer"] !== "string" || typeof e["sdp"] !== "string") return [];
      const lang = e["lang"];
      const role = e["role"];
      return [
        {
          peer: e["peer"],
          sdp: e["sdp"],
          ...(typeof lang === "string" ? { lang } : {}),
          // Only the one role the console acts on differently is carried
          // through. Anything else — including "listener", which is what an
          // absent field already means — leaves this undefined, so a console
          // built before a future role treats that peer as the phone it has
          // always treated an unrecognised offer as.
          ...(role === "remote" ? { role: "remote" as const } : {}),
        },
      ];
    });
  }

  /// Console → room. Publishes what this console is broadcasting, so the phone
  /// can offer exactly those languages instead of a fixed list that promises
  /// what nobody is speaking.
  async publishFeeds(room: string, feeds: RoomFeed[], host?: string): Promise<void> {
    await this.post({ action: "publish-feeds", room, feeds, ...(host ? { host } : {}) });
  }

  /// Listener → room. Null when no console has published (an older console, or
  /// a room that isn't open) — the caller decides what to fall back to.
  async roomFeeds(room: string): Promise<RoomFeed[] | null> {
    const result = await this.post({ action: "feeds", room });
    const feeds = result["feeds"];
    if (!Array.isArray(feeds)) return null;
    const parsed = feeds.flatMap((entry) => {
      const e = entry as Record<string, unknown>;
      if (typeof e["code"] !== "string" || typeof e["name"] !== "string") return [];
      // Only ever set when true. A `false` on the wire and an absent field mean
      // the same thing — a running feed — and carrying both spellings into the
      // page would give the picker two ways to say one state.
      return [
        {
          code: e["code"],
          name: e["name"],
          ...(e["onDemand"] === true ? { onDemand: true } : {}),
        },
      ];
    });
    return parsed.length > 0 ? parsed : null;
  }

  /// Relay (TURN) servers for the room this console holds, or null: no relay
  /// configured, not the room's holder, or the relay slow or down. Console
  /// only — phones never need credentials, because one side on the relay
  /// reaches them. Never throws and never waits more than a few seconds:
  /// without a relay the console simply connects directly.
  async relayServers(room: string, host: string, auth?: string): Promise<RTCIceServer[] | null> {
    try {
      const body: Record<string, unknown> = { action: "ice", room, host };
      if (auth) body["auth"] = auth;
      const result = await Promise.race([
        this.post(body),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), RELAY_TIMEOUT_MS)),
      ]);
      const servers = result?.["iceServers"];
      return Array.isArray(servers) && servers.length > 0 ? (servers as RTCIceServer[]) : null;
    } catch {
      return null;
    }
  }

  async sendAnswer(room: string, peer: string, sdp: string, host?: string): Promise<void> {
    await this.post({ action: "answer", room, peer, sdp, ...(host ? { host } : {}) });
  }

  /// Null until the console has answered this particular listener.
  async pullAnswer(room: string, peer: string): Promise<string | null> {
    const result = await this.post({ action: "pull-answer", room, peer });
    const sdp = result["sdp"];
    return typeof sdp === "string" ? sdp : null;
  }
}

/// Resolves once ICE gathering finishes, so the posted SDP already carries
/// every candidate. Returns immediately if gathering is already complete.
export function iceGathered(pc: RTCPeerConnection, timeoutMs = 5000): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    // A timeout rather than a rejection: a partial candidate set still connects
    // on a LAN, and refusing to publish would be a worse outcome than a slower
    // one. Some networks never reach "complete".
    const timer = setTimeout(finish, timeoutMs);
    function finish(): void {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    }
    function onChange(): void {
      if (pc.iceGatheringState === "complete") finish();
    }
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

/// What a listening phone should do about a connection state change.
///
/// Pure, so the rule is readable and testable on its own rather than buried in
/// three nested conditions inside an event handler — the same reason
/// planReconnect is a function and not a timer. What it decides is whether a
/// congregation hears the rest of the sermon, and the branch that matters is
/// the least obvious one: `disconnected` is genuinely transient in WebRTC after
/// a lost packet or two, AND is also exactly what a candidate pair killed by a
/// wifi roam reports before it sits there forever. It cannot be read as either
/// one on arrival, so it is watched, not acted on.
export type ConnectionAction =
  /// Audio is flowing: stop rebuilding and show the live panel.
  | "settled"
  /// Might come back on its own. Warn, and rebuild if it hasn't.
  | "watch"
  /// Gone. Rebuild now.
  | "rebuild"
  /// On its way, or the page is not listening to anything yet.
  | "ignore";

export function connectionAction(
  state: RTCPeerConnectionState,
  listening: boolean,
): ConnectionAction {
  // Not gated on `listening`: reaching connected is the event that PUTS the
  // page on the live panel, so requiring it to already be there never fires.
  if (state === "connected") return "settled";
  // "new" and "connecting" belong to a join in progress, which has its own
  // status line and its own timeout. Nothing to rebuild yet.
  if (!listening || state === "new" || state === "connecting") return "ignore";
  return state === "disconnected" ? "watch" : "rebuild";
}
