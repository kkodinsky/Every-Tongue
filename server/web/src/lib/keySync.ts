/// Coordinating the church's key backup: what state it is in, and the four
/// things an operator can do to it.
///
/// Separate from both the crypto (lib/keyVault.ts) and the transport
/// (lib/account.ts) because the interesting part is neither — it is the state
/// an operator is looking at, and the rule about when this browser is allowed
/// to overwrite what another laptop stored. That rule is worth being able to
/// test without a Supabase client or a WebCrypto call in the loop.
import type { NamedKeyStore } from "./settings";
import { openKeys, passphraseProblem, sealKeys } from "./keyVault";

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
  pullSealedKeys(): Promise<string | null>;
  pushSealedKeys(sealed: string): Promise<boolean>;
  clearSealedKeys(): Promise<boolean>;
}

export type KeySyncResult = { ok: true } | { ok: false; message: string };

export class KeySync {
  private state: KeySyncState = "off";
  /// Held in memory for the session and never written anywhere. It is no more
  /// exposed than the plaintext keys already in this process, and keeping it
  /// is what lets a key added later in the morning be backed up without
  /// interrogating the operator again.
  private passphrase: string | null = null;

  constructor(
    private readonly keys: NamedKeyStore,
    private readonly transport: KeySyncTransport,
    private readonly onChange: () => void = () => {},
  ) {}

  get status(): KeySyncState {
    return this.state;
  }

  /// Ask the church's row whether a backup exists. Called on sign-in.
  ///
  /// An unlocked session survives a refresh: re-reading the row does not mean
  /// the operator has to re-enter anything, and downgrading them to `locked`
  /// would drop the passphrase that keeps later key edits backed up.
  async refresh(): Promise<void> {
    const sealed = await this.transport.pullSealedKeys();
    if (sealed === null) {
      this.state = "off";
      this.passphrase = null;
    } else if (this.state !== "unlocked") {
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
    const sealed = await sealKeys(passphrase, {
      keys: this.keys.list(),
      selectedId: this.keys.selectedId,
    });
    if (!(await this.transport.pushSealedKeys(sealed))) {
      return { ok: false, message: "Could not reach the account. Nothing was stored." };
    }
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
  async resync(): Promise<void> {
    if (this.state !== "unlocked" || this.passphrase === null) return;
    // An emptied picker is not a backup instruction. Turning it off is.
    if (this.keys.list().length === 0) return;
    const sealed = await sealKeys(this.passphrase, {
      keys: this.keys.list(),
      selectedId: this.keys.selectedId,
    });
    await this.transport.pushSealedKeys(sealed);
  }

  /// Stop storing the church's keys. Local keys are untouched: this is "do not
  /// hold these for us", not "log me out of my own console".
  async disable(): Promise<KeySyncResult> {
    if (!(await this.transport.clearSealedKeys())) {
      return { ok: false, message: "Could not reach the account. The stored keys are still there." };
    }
    this.passphrase = null;
    this.state = "off";
    this.onChange();
    return { ok: true };
  }

  /// Signing out drops the passphrase with the session. The keys stay in the
  /// browser, like every other setting (see AccountClient.signOut).
  forget(): void {
    this.passphrase = null;
    this.state = "off";
    this.onChange();
  }
}
