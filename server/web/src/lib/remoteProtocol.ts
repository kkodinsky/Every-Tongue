/// The wire language between the booth console and a paired remote surface.
///
/// WHY A SECOND SURFACE EXISTS AT ALL. The console is not a view onto a
/// service, it IS the service: one browser tab holding the capture, the engine
/// sockets, the output routing and every listener's peer connection. It cannot
/// be run twice (api/signal.ts refuses a second claim on a room) and it cannot
/// be run on an iPad (no setSinkId, no multi-channel WebAudio). But the booth
/// laptop is frequently also the slides machine, which means the one surface
/// that answers "is the translation still working?" spends the sermon behind
/// ProPresenter — and this product's defining failure is silence nobody
/// notices. So the console stays exactly where it is and gains a REMOTE: a
/// device that mirrors its state and sends it intents.
///
/// PURE, and this file is where the whole contract lives, because the two ends
/// ship in the same bundle but run on different machines and are updated
/// whenever a browser tab is reloaded. A church can very easily have a console
/// on Sunday's build and an iPad that has been asleep since the week before.
/// Everything here is therefore versioned, validated on arrival, and written so
/// that an unknown field is ignored rather than fatal.
///
/// NOTHING HERE TOUCHES THE SERVER. A snapshot carries the sermon's captions
/// and the console's event log; both go straight across the church LAN inside
/// the WebRTC data channel and never reach our infrastructure, which is the
/// same promise listener audio ships under. That is a design constraint, not an
/// optimisation: relaying operator state through a store would put sermon text
/// on a server the church does not own, to save code nobody asked to save.
import { faderLabel } from "./audioMath";
import type { CaptionLine } from "./captionBuffer";
import type { LogEntry } from "../ui/errorLog";
import type { FeedView, OutputTelemetry } from "./consoleView";

/// Bumped when a message's MEANING changes, never for an added field. A remote
/// that does not know the version it is offered refuses to render anything and
/// says which side is behind — a surface that half-understands the console is
/// worse than one that admits it cannot read it.
///
/// 2 (2026-12-11): `setup.slots` is the desk's list of languages, every entry
/// enabled, and a `feed` command's `slot` indexes that list — `enabled: false`
/// with `lang` removes that feed if it still speaks `lang`, an edit carries
/// `cur` (the language it expects there) and is refused on a mismatch, and
/// the index one past the end adds one. A version-1 page
/// would read a list of three as two slots and toggle the wrong thing.
export const REMOTE_PROTOCOL_VERSION = 2;

/// The data channel a remote opens. The REMOTE opens it, never the console: an
/// answerer cannot add a data section the offer did not carry, so a
/// console-created channel would never be negotiated (the same rule the
/// listener caption channel lives by).
export const REMOTE_CHANNEL = "console";

/// Snapshot cadence while a remote is connected. Two a second: fast enough that
/// a state change lands before the operator can walk back to the desk, slow
/// enough that a snapshot carrying captions and a log tail is nothing on a LAN.
export const SNAPSHOT_MS = 500;

/// Input level cadence, sent on its own as a two-field message.
///
/// The meter is the control an operator actually watches, and a meter that
/// updates twice a second is not a meter — it is a number that occasionally
/// changes. So the level rides its own message at 10 Hz (about 200 bytes a
/// second) rather than forcing the whole snapshot to that rate.
///
/// NOT a heartbeat, and that is worth stating because it looks like one. A
/// level only exists while something is being MEASURED: a console in standby
/// sends none, and neither does one whose meter has stopped because the
/// browser throttled a hidden tab — which is the whole situation this feature
/// exists for. Liveness is SNAPSHOT_HEARTBEAT_MS's job.
export const LEVEL_MS = 100;

/// A snapshot is resent at least this often, even when nothing has changed.
///
/// The push is deduplicated — a console in standby is byte-identical twice a
/// second forever — and without this floor "nothing has changed" and "the
/// console has gone away" look exactly alike on the wire. That is the one
/// confusion this product cannot afford: the remote exists to make undetected
/// silence impossible, so it has to be able to tell a quiet console from a
/// dead link.
///
/// PAIRED with STALE_MS, and the pair is the contract: this must stay
/// comfortably under it, or a healthy console gets declared gone and the
/// device rebuilds its connection every few seconds forever.
export const SNAPSHOT_HEARTBEAT_MS = 2000;

/// How long a remote goes without hearing anything before it says so and
/// rebuilds. Two missed heartbeats plus slack.
export const STALE_MS = 5000;

/// How long a remote has to prove itself once its channel opens. Short: the
/// exchange is two messages over an already-connected channel, so anything
/// slower than this is not a paired device having a bad moment, it is somebody
/// holding a channel open without the key.
export const AUTH_TIMEOUT_MS = 10_000;

/// Log lines carried to a remote. The console keeps 50; a remote is read on a
/// held device and is looking for what just happened, not for the service's
/// whole history — and the full log would be most of the snapshot's bytes.
export const LOG_TAIL = 20;

// MARK: - Console → remote

/// The challenge. Sent the moment the channel opens, before anything else and
/// before the console has any idea who this is.
export interface HelloMessage {
  t: "hello";
  v: number;
  nonce: string;
}

/// Authentication accepted. Carries the console's OWN proof, so a remote knows
/// it is looking at its console's state and not at a stranger who claimed the
/// room first and is now showing it a comforting lie (see remoteAuth.ts).
export interface WelcomeMessage {
  t: "welcome";
  proof: string;
  /// What the console calls itself, for the remote's header. The church name
  /// when there is an account, else the room code — something to tell two
  /// consoles apart on a device paired with both.
  console: string;
}

/// Refused, with a reason a person can act on.
export interface DeniedMessage {
  t: "denied";
  why: string;
}

/// One feed as both surfaces read it. Identical to the console's own tile, by
/// construction rather than by coincidence: both are built by
/// consoleView.feedViews, so the two surfaces cannot disagree about whether a
/// language is live.
export interface RemoteFeed extends FeedView {
  /// Language code, so the remote can key captions to a feed.
  language: string;
  holding: boolean;
  /// Set only for a feed a congregant's phone caused.
  onDemand?: boolean;
}

export interface RemoteSnapshot {
  t: "snap";
  atMs: number;
  transport: {
    /// TranslationState["kind"] of the WORST configured feed — the same value
    /// the console's tally shows, for the same reason: with two languages on
    /// air, following the first one lets the second die behind a green light.
    kind: string;
    /// The console's band sentence and its level (lib/consoleView
    /// SessionHealth). Optional: an older console does not send it, and the
    /// remote then falls back to the tally and OUTPUT reading alone.
    health?: { level: "idle" | "ok" | "warn" | "bad"; sentence: string; quiet?: true };
    /// Reconnect attempt, when that is the state.
    attempt?: number;
    live: boolean;
    /// Milliseconds since Go Live, so the remote runs its own clock between
    /// snapshots rather than showing a time that steps twice a second.
    elapsedMs: number;
    /// Why the band is red, already named by language.
    error: string | null;
    /// Whether every running feed is held. The remote's Hold control is an
    /// intent ("be held"), so it needs the current answer to know which one to
    /// send — and a toggle would invert the state on a retried message.
    holding: boolean;
  };
  input: {
    floorDb: number | null;
    peakDbfs: number | null;
    /// The console's own sentences, carried verbatim rather than re-derived.
    /// Both are the console's blind spots made visible, and a remote that
    /// worded them differently would give the booth two accounts of one fault.
    silenceRisk: string | null;
    bleed: string | null;
    device: string;
  };
  output: OutputTelemetry & { volume: number };
  feeds: RemoteFeed[];
  listeners: {
    enabled: boolean;
    room: string | null;
    count: number;
    /// Languages phones asked for, and the ceiling — the money line.
    extra: string | null;
  };
  /// Captions per feed language, so the remote can show any feed's words
  /// without asking the console to switch. The console's own line cap applies,
  /// so this is a handful of lines per language.
  captions: Record<string, CaptionLine[]>;
  /// Real 3-minute speech-density slices (24 buckets, 0…1) per speaker and
  /// configured feed language when a session is running.
  activity?: {
    speaker: number[];
    feeds: Record<string, number[]>;
  };
  /// Newest last, at most LOG_TAIL. Reconciled by seq on the remote, exactly
  /// as the console's own log pane does it.
  log: LogEntry[];
  /// What this console will start on request, for the remote's feed control.
  startable: { code: string; name: string }[];
  /// The console's device and feed setup, so the remote can re-patch it when
  /// the booth laptop is busy with slides and a cable has gone (the church's
  /// tech team, 2026-10-28). Optional: a console from before this field
  /// existed sends none, and the remote hides its Setup block.
  setup?: RemoteSetup;
}

/// A device as a picker shows it.
export interface RemoteDevice {
  id: string;
  label: string;
}

/// Everything the remote's Setup block reads. Channel counts rather than
/// option lists: both ends build the options with the same function
/// (outputChannelOptions / channelOptions), and a 32-channel interface is
/// some fifty output choices per feed that need not ride every snapshot.
export interface RemoteSetup {
  inputs: RemoteDevice[];
  outputs: RemoteDevice[];
  /// The saved choice; null is the system default.
  inputId: string | null;
  outputId: string | null;
  /// null = all channels of the input, down-mixed.
  inputChannel: number | null;
  inputChannelCount: number;
  outputChannelCount: number;
  /// The desk's languages, in order (every one `enabled: true`; the field is
  /// kept from version 1's two fixed slots).
  slots: { enabled: boolean; language: string; output: string }[];
  /// Whether the device lists above are a real listing. "refused" is the
  /// microphone prompt not granted; "pending" is no listing yet. In either, an
  /// empty list must not be read as "unplugged", and the channel counts are
  /// only defaults. Absent means listed.
  listing?: "listed" | "refused" | "pending";
}

/// The outcome of one command, keyed to the id the remote sent.
///
/// Every command is acknowledged, including the ones that changed nothing.
/// A remote that only heard about failures would leave the operator tapping
/// Hold and watching for a state change that a dropped message means is never
/// coming — which on this surface reads as a console that has stopped
/// responding to the desk.
export interface AckMessage {
  t: "ack";
  id: number;
  ok: boolean;
  /// Present when ok is false: what stopped it, in words for the operator.
  why?: string;
}

export interface LevelMessage {
  t: "lvl";
  db: number;
}

export type ConsoleMessage =
  | HelloMessage
  | WelcomeMessage
  | DeniedMessage
  | RemoteSnapshot
  | AckMessage
  | LevelMessage;

// MARK: - Remote → console

export interface AuthMessage {
  t: "auth";
  nonce: string;
  proof: string;
}

/// What a remote may ask the console to do.
///
/// ALL INTENTS, never toggles, and that is the load-bearing decision in this
/// file. A data channel can deliver a message late or a person can tap twice
/// on a laggy iPad; "toggle hold" applied twice is the state you did not ask
/// for, silently, mid-sermon. "Be held" applied twice is being held.
export type RemoteCommand =
  | { do: "arm" }
  | { do: "end" }
  | { do: "hold"; on: boolean }
  | { do: "volume"; v: number }
  | { do: "gate"; db: number | null }
  | { do: "listeners"; on: boolean }
  | { do: "startFeed"; lang: string }
  // Setup. Each names the value it wants, never "next device", for the same
  // reason the transport does. The console refuses all of these while live,
  // exactly as its own Settings does: they apply at the next Go Live.
  | { do: "inputDevice"; id: string | null }
  | { do: "inputChannel"; ch: number | null }
  | { do: "outputDevice"; id: string | null }
  /// `cur` is the language the remote last saw in that place: an edit is
  /// refused if the place now holds another (positions shift on every
  /// removal). Required for an edit of an existing feed, absent on an add.
  | { do: "feed"; slot: number; enabled?: boolean; lang?: string; output?: string; cur?: string }
  | { do: "refreshDevices" };

export interface CommandMessage {
  t: "cmd";
  /// Monotonic per remote, echoed in the ack.
  id: number;
  cmd: RemoteCommand;
}

export type RemoteMessage = AuthMessage | CommandMessage;

// MARK: - Parsing
//
// Everything arriving over the channel is parsed by hand and refused unless it
// is exactly right. A remote is a device somebody paired once and has carried
// around since, and the console is holding a live service: this boundary gets
// the same treatment as the phone's offers, not the benefit of the doubt.

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/// A finite number inside [min, max], or null. Rejects NaN and Infinity, which
/// is the whole reason this is not an inline comparison: `NaN >= 0` is false
/// but `!(NaN < 0)` is true, and one of those spellings lets NaN through to a
/// gain node, where it silences the feed with no error anywhere.
function bounded(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value >= min && value <= max ? value : null;
}

/// Gate floor bounds, paired with GATE_FLOOR_MIN_DB / GATE_FLOOR_MAX_DB in
/// lib/noiseGate.ts. Not imported: this module is the wire contract and must
/// stay free of the audio graph, and a value outside the slider's range is
/// refused rather than clamped so a nonsense command is visible as one.
const GATE_MIN_DB = -80;
const GATE_MAX_DB = -10;

/// The language tag a remote may ask for a feed in. Deliberately loose — the
/// console decides whether it can speak it (and refuses with a reason); this
/// only bounds what can arrive.
const LANG_PATTERN = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{2,8})?$/;

/// Nonces and proofs are hex of a fixed length on both sides. Checked here so a
/// malformed handshake is refused before any crypto is attempted.
const HEX_PATTERN = /^[0-9a-f]{32,128}$/;

/// A browser device id: opaque, but bounded so a nonsense one is refused here.
/// Whether it names a device this console can see is the store's question.
const DEVICE_ID_MAX = 512;

/// An encoded output ("device", "m3", "s0"; see lib/outputChannels.ts).
const OUTPUT_PATTERN = /^(device|[ms]\d{1,3})$/;

/// Highest channel index a command may name. Far above any browser's ceiling,
/// so it only refuses garbage; the store checks the real count.
const CHANNEL_MAX = 255;

/// Highest feed index a command may name. The desk's languages are a list
/// with no fixed length since 2026-12-11 (version 2), and an index one past
/// the end adds a feed; this only refuses garbage — the store checks the real
/// list. Far above the number of languages the engine speaks.
const SLOT_MAX = 63;

function deviceId(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && value.length > 0 && value.length <= DEVICE_ID_MAX
    ? value
    : undefined;
}

export function parseRemoteMessage(raw: unknown): RemoteMessage | null {
  let body: Record<string, unknown> | null;
  try {
    body = record(typeof raw === "string" ? JSON.parse(raw) : raw);
  } catch {
    return null;
  }
  if (!body) return null;
  if (body["t"] === "auth") {
    const nonce = body["nonce"];
    const proof = body["proof"];
    if (typeof nonce !== "string" || !HEX_PATTERN.test(nonce)) return null;
    if (typeof proof !== "string" || !HEX_PATTERN.test(proof)) return null;
    return { t: "auth", nonce, proof };
  }
  if (body["t"] !== "cmd") return null;
  const id = bounded(body["id"], 0, Number.MAX_SAFE_INTEGER);
  if (id === null || !Number.isInteger(id)) return null;
  const cmd = parseCommand(body["cmd"]);
  return cmd === null ? null : { t: "cmd", id, cmd };
}

export function parseCommand(raw: unknown): RemoteCommand | null {
  const body = record(raw);
  if (!body) return null;
  switch (body["do"]) {
    case "arm":
      return { do: "arm" };
    case "end":
      return { do: "end" };
    case "hold":
      return typeof body["on"] === "boolean" ? { do: "hold", on: body["on"] } : null;
    case "volume": {
      const v = bounded(body["v"], 0, 1);
      return v === null ? null : { do: "volume", v };
    }
    case "gate": {
      // null is a real value here — the gate off — and is not the same thing as
      // a missing field, which is a malformed command.
      if (body["db"] === null) return { do: "gate", db: null };
      const db = bounded(body["db"], GATE_MIN_DB, GATE_MAX_DB);
      return db === null ? null : { do: "gate", db };
    }
    case "listeners":
      return typeof body["on"] === "boolean" ? { do: "listeners", on: body["on"] } : null;
    case "startFeed": {
      const lang = body["lang"];
      return typeof lang === "string" && LANG_PATTERN.test(lang)
        ? { do: "startFeed", lang }
        : null;
    }
    case "inputDevice":
    case "outputDevice": {
      const id = deviceId(body["id"]);
      return id === undefined ? null : { do: body["do"], id };
    }
    case "inputChannel": {
      if (body["ch"] === null) return { do: "inputChannel", ch: null };
      const ch = bounded(body["ch"], 0, CHANNEL_MAX);
      return ch === null || !Number.isInteger(ch) ? null : { do: "inputChannel", ch };
    }
    case "feed": {
      const slot = bounded(body["slot"], 0, SLOT_MAX);
      if (slot === null || !Number.isInteger(slot)) return null;
      const cmd: Extract<RemoteCommand, { do: "feed" }> = { do: "feed", slot };
      const { enabled, lang, output, cur } = body;
      if (cur !== undefined) {
        if (typeof cur !== "string" || !LANG_PATTERN.test(cur)) return null;
        cmd.cur = cur;
      }
      if (enabled !== undefined) {
        if (typeof enabled !== "boolean") return null;
        cmd.enabled = enabled;
      }
      if (lang !== undefined) {
        if (typeof lang !== "string" || !LANG_PATTERN.test(lang)) return null;
        cmd.lang = lang;
      }
      if (output !== undefined) {
        if (typeof output !== "string" || !OUTPUT_PATTERN.test(output)) return null;
        cmd.output = output;
      }
      // A feed command that changes nothing is a malformed one.
      return cmd.enabled === undefined && cmd.lang === undefined && cmd.output === undefined
        ? null
        : cmd;
    }
    case "refreshDevices":
      return { do: "refreshDevices" };
    default:
      return null;
  }
}

export function parseConsoleMessage(raw: unknown): ConsoleMessage | null {
  let body: Record<string, unknown> | null;
  try {
    body = record(typeof raw === "string" ? JSON.parse(raw) : raw);
  } catch {
    return null;
  }
  if (!body) return null;
  switch (body["t"]) {
    case "hello": {
      const v = bounded(body["v"], 0, 1000);
      const nonce = body["nonce"];
      if (v === null || typeof nonce !== "string" || !HEX_PATTERN.test(nonce)) return null;
      return { t: "hello", v, nonce };
    }
    case "welcome": {
      const proof = body["proof"];
      if (typeof proof !== "string" || !HEX_PATTERN.test(proof)) return null;
      const name = body["console"];
      return { t: "welcome", proof, console: typeof name === "string" ? name : "Console" };
    }
    case "denied":
      return { t: "denied", why: typeof body["why"] === "string" ? body["why"] : "refused" };
    case "ack": {
      const id = bounded(body["id"], 0, Number.MAX_SAFE_INTEGER);
      if (id === null) return null;
      const why = body["why"];
      return {
        t: "ack",
        id,
        ok: body["ok"] === true,
        ...(typeof why === "string" ? { why } : {}),
      };
    }
    case "lvl": {
      // The meter's own floor is −80; anything below reads as silence. Bounded
      // rather than trusted because it drives a canvas width.
      const db = bounded(body["db"], -200, 20);
      return db === null ? null : { t: "lvl", db };
    }
    case "snap":
      // Structurally trusted beyond its shape, and this is the one asymmetry in
      // this file. A snapshot only ever reaches a remote that has verified the
      // console's own proof — so its author is the paired console, and
      // re-validating forty fields would buy nothing but a way for a new field
      // to blank the surface. Field ACCESS on the remote is defensive instead
      // (every read has a fallback), which is what actually protects a paired
      // iPad running last week's build.
      return isSnapshot(body) ? (body as unknown as RemoteSnapshot) : null;
    default:
      return null;
  }
}

/// The minimum a snapshot must carry for the remote to render anything at all.
/// Everything past this is read with a fallback.
function isSnapshot(body: Record<string, unknown>): boolean {
  return (
    record(body["transport"]) !== null &&
    record(body["input"]) !== null &&
    record(body["output"]) !== null &&
    Array.isArray(body["feeds"]) &&
    record(body["listeners"]) !== null
  );
}

/// How a command reads in the console's event log.
///
/// The booth must never have to wonder why the session ended, so every command
/// a remote lands is written down in the operator's own log, in the operator's
/// own words, naming the device. This is the sentence.
export function describeCommand(cmd: RemoteCommand): string {
  switch (cmd.do) {
    case "arm":
      return "go live";
    case "end":
      return "end session";
    case "hold":
      return cmd.on ? "hold" : "resume";
    case "volume":
      return `volume ${faderLabel(cmd.v)}`;
    case "gate":
      return cmd.db === null ? "gate off" : `gate ${cmd.db} dBFS`;
    case "listeners":
      return cmd.on ? "open the listener room" : "close the listener room";
    case "startFeed":
      return `start ${cmd.lang}`;
    case "inputDevice":
      return "change the input device";
    case "inputChannel":
      return cmd.ch === null ? "input: all channels" : `input channel ${cmd.ch + 1}`;
    case "outputDevice":
      return "change the output device";
    case "feed": {
      const parts = [
        cmd.enabled === undefined ? null : cmd.enabled ? "on" : "off",
        cmd.lang === undefined ? null : cmd.lang,
        cmd.output === undefined ? null : `output ${cmd.output}`,
      ].filter((p): p is string => p !== null);
      return `feed ${cmd.slot + 1}: ${parts.join(", ")}`;
    }
    case "refreshDevices":
      return "refresh devices";
  }
}
