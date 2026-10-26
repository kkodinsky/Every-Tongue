/// Pairing and mutual authentication for the remote surface.
///
/// THE PROBLEM THIS SOLVES. A remote can end the service, so knowing where the
/// console is cannot be what authorizes talking to it. The listener room is
/// gated by a code that is printed on a sign by the door — deliberately not a
/// secret — and a control surface behind that would let anyone who read the
/// sign hold the sermon. So a remote is PAIRED: the console mints a key, shows
/// it once as a QR on the booth screen, and only a device that can prove it
/// holds that key is shown any state or allowed any command.
///
/// THE KEY NEVER CROSSES THE WIRE. Not because the channel is untrusted — it is
/// DTLS, and it is peer-to-peer on the church's own LAN — but because the thing
/// on the other end of it is only the console if somebody claimed the rendezvous
/// room honestly. A stranger who claimed the remote room first would be handed
/// a bearer token by every iPad that tried to reconnect. So both sides prove
/// knowledge of the key over two nonces instead, and the REMOTE checks the
/// console's proof before it renders a single word: an operator glancing at an
/// iPad has no way to tell a comforting lie about a dead service from the truth,
/// so the surface refuses to show anything it cannot attribute to its console.
///
/// The proofs are HMAC-SHA-256, labelled per direction so neither side's proof
/// can be replayed as the other's. Nonces are fresh per connection, so nothing
/// captured from one is worth anything on the next.
///
/// The pairing key lives in localStorage on both ends. On the console it is one
/// more entry beside the room secret it already keeps; on the iPad it is the
/// whole of what pairing means. Rotating it ("Unpair devices") invalidates
/// every paired device at once, which is the only revocation a church needs and
/// the only one worth the code — a per-device roster would ask the booth to
/// manage an access list for the one iPad they own.
import { normalizeRoomCode } from "./signaling";

/// Bytes of key material. 32 hex characters of a CSPRNG: unguessable, and short
/// enough that the pairing QR stays a sparse code that scans off a laptop
/// screen at arm's length in a dim booth.
const KEY_BYTES = 16;
const NONCE_BYTES = 16;

/// Shape both sides check a stored or received key against, so a value somebody
/// edited in devtools fails at the door rather than making every handshake fail
/// for reasons nobody can see.
const KEY_PATTERN = /^[0-9a-f]{32}$/;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function generateRemoteKey(): string {
  return hex(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
}

export function generateNonce(): string {
  return hex(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
}

export function isValidRemoteKey(value: string): boolean {
  return KEY_PATTERN.test(value);
}

/// Which side a proof is FOR. Labelling is what stops the console's own proof
/// being replayed back at it as a remote's — without it, one HMAC over the two
/// nonces would authenticate in both directions and a man in the middle could
/// simply pass each side's proof to the other.
export type Party = "remote" | "console";

/// The proof `party` owes for this pair of nonces.
///
/// Both nonces are in the message, and in a fixed order, so neither side can
/// choose the whole input: a console that picked the entire signed string could
/// replay a proof it had seen before, and so could a remote.
export async function proofFor(
  key: string,
  party: Party,
  consoleNonce: string,
  remoteNonce: string,
): Promise<string> {
  const material = new TextEncoder().encode(key);
  const imported = await crypto.subtle.importKey(
    "raw",
    material,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = new TextEncoder().encode(`clt-remote|${party}|${consoleNonce}|${remoteNonce}`);
  const signature = await crypto.subtle.sign("HMAC", imported, message);
  return hex(new Uint8Array(signature));
}

/// Constant-time over equal lengths, for the same reason api/signal.ts compares
/// room secrets this way: a comparison that returns early leaks how much of a
/// guess was right, and it costs nothing to not do that.
export function sameProof(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/// What the pairing QR encodes, and what the remote page reads back.
export interface Pairing {
  room: string;
  key: string;
}

/// The URL the booth screen shows as a QR.
///
/// The pairing goes in the FRAGMENT, never the query. A fragment is not sent to
/// the server, does not reach a proxy's logs, and does not end up in the access
/// log of the deployment that serves the page — and this is a key that ends a
/// service. The remote page strips it from the address bar the moment it has
/// read it, so the iPad's own history does not keep it either.
export function pairingUrl(base: string, pairing: Pairing): string {
  const url = new URL(REMOTE_PATH, base);
  url.hash = `r=${pairing.room}&k=${pairing.key}`;
  return url.toString();
}

/// Root-absolute, for exactly the reason LISTEN_PATH is (lib/joinQr.ts): the
/// console is served from /console/, so a relative path resolves to
/// /console/remote and 404s — and the one URL that must not be wrong is the one
/// somebody scans off a screen while a service is starting.
export const REMOTE_PATH = "/remote";

/// Reads a pairing out of a URL fragment, or null when there isn't one.
/// Tolerates the leading "#" being present or absent, since callers pass
/// `location.hash` and stored strings alike.
export function parsePairing(fragment: string): Pairing | null {
  const params = new URLSearchParams(fragment.replace(/^#/, ""));
  const room = params.get("r");
  const key = params.get("k");
  if (!room || !key) return null;
  // The room is held to the same alphabet every other code in this app uses,
  // so a mistyped manual pairing is refused here rather than becoming a
  // rendezvous on a room that cannot exist.
  const normalized = normalizeRoomCode(room);
  if (normalized === null || !isValidRemoteKey(key)) return null;
  return { room: normalized, key };
}
