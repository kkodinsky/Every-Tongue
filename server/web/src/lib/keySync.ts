/// Coordinating the church's key backup: what state it is in, and the four
/// things an operator can do to it.
///
/// Separate from both the crypto (lib/keyVault.ts) and the transport
/// (lib/account.ts) because the interesting part is neither — it is the state
/// an operator is looking at, and the rule about when this browser is allowed
/// to overwrite what another laptop stored. That rule is worth being able to
/// test without a Supabase client or a WebCrypto call in the loop.
import type { NamedKeyStore } from "./settings";
import { openKeys, passphraseProblem, sealKeys, type SealedPayload } from "./keyVault";

/// What the Settings panel is showing.
///
/// - `off` — nothing is stored for this church. The keys live in this browser
///   and nowhere else, which is how the console has always worked.
/// - `locked` — a backup exists and this browser has not opened it. The
///   operator sees a passphrase field. Note that a locked console is still
///   perfectly usable with whatever keys it already has: this is a way to get
///   keys, never a gate in front of them.
/// - `unlocked` — the passphrase is held for this session, so adding or
///   removing a key re-seals and re-uploads without asking again.
export type KeySyncState = "off" | "locked" | "unlocked";

export interface KeySyncTransport {
  /// The stored ciphertext; null when the church has no backup; undefined when
  /// the row could not be read. The two non-answers are different: "none" is
  /// acted on, "unknown" changes nothing (see Account.pullSealedKeys).
  pullSealedKeys(): Promise<string | null | undefined>;
  pushSealedKeys(sealed: string): Promise<boolean>;
  clearSealedKeys(): Promise<boolean>;
}

/// The two wifi fields the backup carries alongside the keys (see
/// SealedPayload.wifi). Settings satisfies this as it stands.
export interface WifiFields {
  wifiSsid: string | null;
  wifiPassword: string;
}

export type KeySyncResult = { ok: true } | { ok: false; message: string };

export class KeySync {
  private state: KeySyncState = "off";
  /// Held in memory for the session and never written anywhere. It is no more
  /// exposed than the plaintext keys already in this process, and keeping it
  /// is what lets a key added later in the morning be backed up without
  /// interrogating the operator again.
  private passphrase: string | null = null;
  /// The sealed string this session last wrote or opened. Every seal uses a
  /// fresh salt and iv, so only this browser's own successful write can ever
  /// match the row again — and when it does, there is nothing to learn from
  /// decrypting it: AES-GCM is deterministic and authenticated, so the same
  /// bytes under the same passphrase are the same keys. Skipping the open on a
  /// match is what keeps a key edit at one 600k-round derivation instead of
  /// two, and an hourly token refresh at none.
  private knownSealed: string | null = null;
  /// True while resync() is between reading the row and writing it. A refresh
  /// that lands inside that window must not restore the OLD blob over the key
  /// the operator just added; the resync is about to replace it anyway.
  private writing = false;

  constructor(
    private readonly keys: NamedKeyStore,
    private readonly transport: KeySyncTransport,
    private readonly onChange: () => void = () => {},
    private readonly wifi: WifiFields | null = null,
  ) {}

  /// What gets sealed: the picker, and the church wifi as one unit.
  private payload(): SealedPayload {
    const payload: SealedPayload = { keys: this.keys.list(), selectedId: this.keys.selectedId };
    if (this.wifi) {
      const ssid = this.wifi.wifiSsid;
      payload.wifi = ssid === null ? null : { ssid, password: this.wifi.wifiPassword };
    }
    return payload;
  }

  /// Take the stored wifi, when the blob carries any opinion about it. Both
  /// fields are written, so this machine never ends up with one laptop's
  /// network name and another's password.
  private restoreWifi(payload: SealedPayload): void {
    if (!this.wifi || payload.wifi === undefined) return;
    this.wifi.wifiSsid = payload.wifi?.ssid ?? null;
    this.wifi.wifiPassword = payload.wifi?.password ?? "";
  }

  get status(): KeySyncState {
    return this.state;
  }

  /// Ask the church's row whether a backup exists. Called on sign-in.
  ///
  /// An unlocked session survives a refresh: re-reading the row does not mean
  /// the operator has to re-enter anything, and downgrading them to `locked`
  /// would drop the passphrase that keeps later key edits backed up.
  ///
  /// But an unlocked session is not taken on trust either. Another laptop may
  /// have re-sealed the backup under a new passphrase, or removed a key from
  /// it, since this one unlocked. So while unlocked, the held passphrase is
  /// tried against the row: if it opens, whatever is in there becomes this
  /// browser's keys (the backup is the shared truth); if it does not, this
  /// session is `locked` again and says so, rather than carrying on and
  /// overwriting the other laptop's work on the next edit. A row that could
  /// not be read changes nothing.
  ///
  /// What it takes from the row is the LIST. The selection stays this
  /// laptop's: which key the feed on air bills to is decided at the desk, and
  /// the engine re-reads it at every ~10-minute reconnect — an hourly token
  /// refresh that adopted the office laptop's selection would move a live
  /// service onto another account mid-sermon. Only a selection that no longer
  /// exists in the list gives way.
  async refresh(): Promise<void> {
    const sealed = await this.transport.pullSealedKeys();
    if (sealed === undefined) return;
    if (sealed === null) {
      this.state = "off";
      this.passphrase = null;
      this.knownSealed = null;
    } else if (this.state === "unlocked" && this.passphrase !== null) {
      if (sealed !== this.knownSealed && !this.writing) {
        const payload = await openKeys(this.passphrase, sealed);
        if (payload === null) {
          this.state = "locked";
          this.passphrase = null;
          this.knownSealed = null;
        } else {
          const selected = this.keys.selectedId;
          this.keys.restore(payload.keys, payload.selectedId);
          if (selected !== null && this.keys.list().some((k) => k.id === selected)) {
            this.keys.selectedId = selected;
          }
          // The wifi has no such live-service hazard: it is read when the sheet
          // is drawn, and the backup is the shared truth.
          this.restoreWifi(payload);
          this.knownSealed = sealed;
        }
      }
    } else {
      this.state = "locked";
    }
    this.onChange();
  }

  /// Start backing this church's keys up, under a passphrase it chooses.
  ///
  /// Refuses to seal an empty picker. A church that turns this on before
  /// pasting a key would otherwise store an empty list and, on the next
  /// laptop, faithfully restore nothing over keys that were already there.
  async enable(passphrase: string): Promise<KeySyncResult> {
    const problem = passphraseProblem(passphrase);
    if (problem) return { ok: false, message: problem };
    if (this.keys.list().length === 0) {
      return { ok: false, message: "Add an API key first — there is nothing to back up yet." };
    }
    const sealed = await sealKeys(passphrase, this.payload());
    if (!(await this.transport.pushSealedKeys(sealed))) {
      return { ok: false, message: "Could not reach the account. Nothing was stored." };
    }
    this.knownSealed = sealed;
    this.passphrase = passphrase;
    this.state = "unlocked";
    this.onChange();
    return { ok: true };
  }

  /// Bring the church's keys onto this machine.
  ///
  /// The restore is wholesale (see NamedKeyStore.restore) and only happens
  /// after the blob has actually opened, so a wrong passphrase costs an error
  /// line and nothing else — in particular it never clears the keys this
  /// browser already had.
  async unlock(passphrase: string): Promise<KeySyncResult> {
    const sealed = await this.transport.pullSealedKeys();
    if (sealed === undefined) {
      return { ok: false, message: "Could not reach the account. Try again in a moment." };
    }
    if (sealed === null) {
      this.state = "off";
      this.onChange();
      return { ok: false, message: "This church has no stored keys." };
    }
    const payload = await openKeys(passphrase, sealed);
    if (payload === null) {
      return { ok: false, message: "That passphrase did not open the keys." };
    }
    this.keys.restore(payload.keys, payload.selectedId);
    this.restoreWifi(payload);
    this.knownSealed = sealed;
    this.passphrase = passphrase;
    this.state = "unlocked";
    this.onChange();
    return { ok: true };
  }

  /// Re-seal after the picker changed. Silent by design: it rides on adding or
  /// removing a key, and an operator doing that has not asked to be told about
  /// the backup. A failure leaves the stored blob as it was, which is stale
  /// rather than wrong — and `status` still reads unlocked, so the next edit
  /// tries again.
  ///
  /// Looks before it writes. The row is the church's, not this laptop's: if
  /// another machine has switched the backup off since this one unlocked, the
  /// answer is to follow suit, not to re-create the row it just deleted; and if
  /// the blob no longer opens under the held passphrase, another machine has
  /// re-sealed it under a new one, and writing the old one back would lock
  /// THEM out. Both cases downgrade this session and stop.
  async resync(): Promise<void> {
    if (this.state !== "unlocked" || this.passphrase === null) return;
    // An emptied picker is not a backup instruction. Turning it off is.
    if (this.keys.list().length === 0) return;
    this.writing = true;
    try {
      const current = await this.transport.pullSealedKeys();
      if (current === undefined) return; // could not look; leave the row alone
      if (current === null) {
        this.state = "off";
        this.passphrase = null;
        this.knownSealed = null;
        this.onChange();
        return;
      }
      // Our own last write needs no proof; anything else has to open first.
      if (current !== this.knownSealed && (await openKeys(this.passphrase, current)) === null) {
        this.state = "locked";
        this.passphrase = null;
        this.knownSealed = null;
        this.onChange();
        return;
      }
      const sealed = await sealKeys(this.passphrase, this.payload());
      if (await this.transport.pushSealedKeys(sealed)) this.knownSealed = sealed;
    } finally {
      this.writing = false;
    }
  }

  /// Stop storing the church's keys. Local keys are untouched: this is "do not
  /// hold these for us", not "log me out of my own console".
  async disable(): Promise<KeySyncResult> {
    if (!(await this.transport.clearSealedKeys())) {
      return { ok: false, message: "Could not reach the account. The stored keys are still there." };
    }
    this.passphrase = null;
    this.knownSealed = null;
    this.state = "off";
    this.onChange();
    return { ok: true };
  }

  /// Signing out drops the passphrase with the session. The keys stay in the
  /// browser, like every other setting (see AccountClient.signOut).
  forget(): void {
    this.passphrase = null;
    this.knownSealed = null;
    this.state = "off";
    this.onChange();
  }
}
