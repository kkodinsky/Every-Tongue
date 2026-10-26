/// Sealing the church's provider API keys so they can cross machines without
/// this deployment ever being able to read them.
///
/// The problem: every setting a church has syncs through its account except
/// the API key, so a volunteer on a fresh laptop gets the whole desk back
/// minus the one field without which nothing runs. The obvious fix — put the
/// key in `console_config` with everything else — makes that table a wallet.
/// Anything that can read it collects a credential that spends real money, and
/// it retires the claim the entire bring-your-own-key design rests on: the key
/// goes from the browser to the provider and nowhere else.
///
/// So the browser encrypts, and the server carries. AES-GCM under a key
/// derived from a passphrase the church chooses; the passphrase is never sent,
/// never stored, and never derivable from what is. A dump of the table is
/// random bytes. This deployment is a courier that cannot open the envelope,
/// which is the only arrangement where holding these beats making somebody
/// retype them.
///
/// The trade is honest and worth stating: forget the passphrase and the keys
/// are gone, because there is nobody who could recover them. That costs a
/// paste of the original key, which is exactly where the church already is
/// today, so the worst case of turning this on is the current behaviour.
///
/// WebCrypto only — no dependency, and nothing here rolls its own anything.

/// PBKDF2 rounds. High enough to make a stolen blob expensive to attack
/// offline with a weak passphrase (the realistic threat: a church picks
/// something a person could guess), low enough that unlocking on a sound-desk
/// laptop is a moment, not a hang. OWASP's floor for PBKDF2-HMAC-SHA256 was
/// 600k when this was written; the number is stored with the blob so raising
/// it later does not strand anything already sealed.
export const KDF_ITERATIONS = 600_000;

const SALT_BYTES = 16;
const IV_BYTES = 12; // AES-GCM standard; longer is not better here

/// Everything the console needs handed back on a new machine: the named keys
/// and which one was selected. Deliberately the whole picker state rather than
/// one key string — a church with two keys ("Youth account", "Main") has that
/// distinction for a reason, and restoring the list without the selection
/// would silently start billing the wrong account.
///
/// The church wifi rides in here too (since 2026-10-26), name and password
/// together. The password is the same kind of thing as the keys — a secret the
/// readable `console_config` row must not collect — and the name cannot travel
/// without it: an SSID with no password draws an open-network QR (see
/// wifiPayload), which on a secured network prints a code that cannot join.
/// `null` means the church has no wifi on its sheet. ABSENT means the blob was
/// sealed before wifi travelled, and says nothing either way — so opening one
/// must leave this machine's wifi alone rather than clear it.
export interface SealedPayload {
  keys: unknown;
  selectedId: string | null;
  wifi?: SealedWifi | null;
}

export interface SealedWifi {
  ssid: string;
  password: string;
}

/// Versioned so the format can change without a blob written by an older
/// console becoming unreadable garbage. An unknown version fails closed.
interface Envelope {
  v: 1;
  kdf: number;
  salt: string;
  iv: string;
  data: string;
}

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
};

const fromBase64 = (value: string): Uint8Array => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

async function deriveKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  // NFC first. The same Estonian phrase can arrive as composed characters from
  // one keyboard and decomposed ones from a paste or another OS; both look
  // identical on screen and derive different keys. Normalising means "the
  // passphrase did not open the keys" is only ever said of a wrong passphrase.
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase.normalize("NFC")),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/// Seal the picker state under `passphrase`. A fresh salt and iv every time, so
/// re-sealing the same keys twice produces different bytes and the table says
/// nothing about whether anything actually changed.
export async function sealKeys(passphrase: string, payload: SealedPayload): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(passphrase, salt, KDF_ITERATIONS);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    plaintext,
  );
  const envelope: Envelope = {
    v: 1,
    kdf: KDF_ITERATIONS,
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(data)),
  };
  return JSON.stringify(envelope);
}

/// Open a sealed blob, or return null.
///
/// NULL FOR EVERY FAILURE, on purpose, and the caller must not try to
/// distinguish them: a wrong passphrase, a truncated blob, a tampered
/// ciphertext and a format from the future are all "this did not open". AES-GCM
/// authenticates, so a modified blob fails here rather than decrypting into
/// something plausible — there is no path where a caller ends up with keys that
/// somebody else wrote.
export async function openKeys(
  passphrase: string,
  sealed: string,
): Promise<SealedPayload | null> {
  let envelope: Envelope;
  try {
    const parsed = JSON.parse(sealed) as Partial<Envelope>;
    if (parsed.v !== 1) return null;
    if (typeof parsed.kdf !== "number" || !Number.isFinite(parsed.kdf) || parsed.kdf < 1) {
      return null;
    }
    // A hostile row could otherwise ask this browser to spend a minute in
    // PBKDF2 and call it an unlock attempt.
    if (parsed.kdf > 5_000_000) return null;
    if (typeof parsed.salt !== "string" || typeof parsed.iv !== "string") return null;
    if (typeof parsed.data !== "string") return null;
    envelope = parsed as Envelope;
  } catch {
    return null;
  }

  try {
    const key = await deriveKey(passphrase, fromBase64(envelope.salt), envelope.kdf);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(envelope.iv) as BufferSource },
      key,
      fromBase64(envelope.data) as BufferSource,
    );
    const payload = JSON.parse(new TextDecoder().decode(plaintext)) as Partial<SealedPayload>;
    if (!Array.isArray(payload.keys)) return null;
    const selectedId = typeof payload.selectedId === "string" ? payload.selectedId : null;
    const opened: SealedPayload = { keys: payload.keys, selectedId };
    if ("wifi" in payload) opened.wifi = parseWifi(payload.wifi);
    return opened;
  } catch {
    return null;
  }
}

/// Anything that is not a well-formed wifi entry reads as "no wifi" rather than
/// failing the whole open: the keys in the same blob are still good, and a
/// garbled sheet entry is not a reason to withhold them.
function parseWifi(value: unknown): SealedWifi | null {
  if (typeof value !== "object" || value === null) return null;
  const { ssid, password } = value as Partial<SealedWifi>;
  if (typeof ssid !== "string" || ssid.trim() === "" || typeof password !== "string") return null;
  return { ssid, password };
}

/// The shortest passphrase this will seal under.
///
/// A number, not a character-class rule. The blob is offline-attackable by
/// anyone who obtains it, and length is the only property that reliably helps;
/// demanding a digit and a capital produces "Church1!" and a false sense of
/// having done something. The Settings copy asks for a few words instead.
export const MIN_PASSPHRASE_LENGTH = 12;

export function passphraseProblem(passphrase: string): string | null {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    return `Use at least ${MIN_PASSPHRASE_LENGTH} characters — a short phrase of a few words is ideal.`;
  }
  return null;
}
