import { faderToLinearVolume, linearVolumeToFader } from "./audioMath";
import { MAX_ROOM_LANGUAGES } from "./geminiLive";
import { allowlistedGeminiLiveModel, type GeminiLiveModelId } from "./geminiModels";
import { GATE_FLOOR_MAX_DB, GATE_FLOOR_MIN_DB } from "./noiseGate";
import { generateRemoteKey, isValidRemoteKey } from "./remoteAuth";
import { generateRoomCode, normalizeRoomCode } from "./signaling";

/// Persisted operator setup: device choices, target language, API keys.
/// A church runs the same configuration most weeks, so remembering the last
/// choice saves fiddling before a service. Backed by localStorage in the app;
/// tests inject a fake. (Successor to Sources/Translation/LanguageSelection.swift's
/// LanguageStore, widened to the console's whole setup.)
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  /// Listing keys, as localStorage does. Optional: only the event outbox needs
  /// it (to find queues another tab left), and a storage without it works.
  readonly length?: number;
  key?(index: number): string | null;
}

const KEYS = {
  inputDevice: "inputDeviceId",
  inputChannel: "inputChannel",
  outputDevice: "outputDeviceId",
  /// Legacy: the output volume as a LINEAR gain, before the fader went dB.
  /// Still written (as the equivalent gain) so a console on an older build
  /// that pulls the church's config plays at the same level.
  defaultVolume: "defaultVolume",
  /// The output fader position on the dB fader (see faderToGain).
  outputFader: "outputFader",
  captionLineCount: "captionLineCount",
  saveTranscripts: "saveTranscripts",
  sharingOffPending: "sharingOffPending",
  tourSeen: "tourSeen",
  notesSeen: "notesSeenDate",
  /// The languages the desk runs, as a list (since 2026-12-11).
  feeds: "feeds",
  /// The two-slot shape builds before the list read and wrote. Still written,
  /// as the first two feeds, so an older console in the same church runs the
  /// same service; and read back when an older build changed it since.
  channelSlots: "channelSlots",
  inputFloorDb: "inputFloorDb",
  geminiKey: "geminiApiKey",
  geminiKeys: "geminiApiKeys",
  geminiKeyId: "geminiApiKeyId",
  geminiGlossary: "geminiGlossary",
  geminiGlossaryName: "geminiGlossaryName",
  /// Optional 0–3 spoken-language hints sent via systemInstruction.
  roomLanguages: "roomLanguages",
  /// Which Live translate model a session opens. Absent means the deployment
  /// default (Gemini 4 unless VITE_GEMINI_LIVE_MODEL names another allowlisted id).
  geminiLiveModel: "geminiLiveModel",
  listenersEnabled: "listenersEnabled",
  fixedRoomCode: "fixedRoomCode",
  onDemandLimit: "onDemandFeedLimit",
  /// "Let phones choose any language", once chosen on this build: "1" or "0".
  phonesChoose: "phonesChooseLanguages",
  /// The ceiling a church carried over from the old "languages started on
  /// request", saved the first time the switch is touched on this build, so
  /// turning it off and on (which rewrites the old key) cannot lose it.
  phonesChooseCapCarried: "phonesChooseCapCarried",
  // The paired-remote trio. DELIBERATELY ABSENT from consoleConfig's
  // SYNCED_KEYS, and it must stay that way: pairing is an agreement between two
  // specific devices, so carrying the key to a fresh laptop would let an iPad
  // paired weeks ago drive a console nobody in the room paired it with. A
  // church that moves machines re-scans the code, which takes one tap at the
  // desk and is the honest amount of work for what it authorises.
  remoteEnabled: "remoteEnabled",
  remoteRoom: "remoteRoom",
  remoteKey: "remoteKey",
  /// Set the first time a device pairs, cleared by Unpair. Local for the same
  /// reason as the trio above. Only the remote's poll cadence reads it.
  remotePaired: "remotePaired",
  /// Set once the old switch has been read for remotePaired (see the
  /// constructor), so it is read once and never again.
  remotePairedSeeded: "remotePairedSeeded",
} as const;

/// One operator-supplied API key, remembered under a name the booth chooses.
/// Names exist so a console two people set up can answer "whose account is
/// this billing?" at a glance instead of by digging through localStorage.
export interface NamedKey {
  id: string;
  name: string;
  key: string;
}

function isNamedKey(value: unknown): value is NamedKey {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" && typeof v.name === "string" && typeof v.key === "string";
}

/// The church's own API keys for one provider, plus which one is selected.
/// Browser-local — a key here goes straight to the provider, and usage lands
/// on that account. The only copy that ever reaches our server is the
/// ciphertext the church may opt to store (lib/keyVault.ts), sealed under a
/// passphrase this deployment never sees. No selection (null) means no
/// credential at all, which is what the setup checklist gates Go Live on.
///
/// Keyed by the provider's own storage names, even though Google has been the
/// only provider since 2026-08-20: a future second provider must start with an
/// empty list rather than inherit credentials that can only 401 against it.
export class NamedKeyStore {
  constructor(
    private readonly storage: KeyValueStorage,
    private readonly listKey: string,
    private readonly selectionKey: string,
    private readonly legacyKey: string,
  ) {}

  /// Folds the pre-naming single pasted key into the named list, once, and
  /// leaves the operator selected on it. Their sessions were already billing to
  /// that key, so dropping it on upgrade would strand a working console — and
  /// while there was still a built-in key to fall back to, it would have moved
  /// real money to someone else's account.
  migrate(): void {
    const legacy = this.storage.getItem(this.legacyKey);
    if (legacy === null) return;
    this.storage.removeItem(this.legacyKey);
    if (legacy.trim() === "" || this.list().length > 0) return;
    this.selectedId = this.add("My key", legacy).id;
  }

  list(): NamedKey[] {
    const raw = this.storage.getItem(this.listKey);
    if (raw === null) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return []; // a corrupted list must not wedge the console before a service
    }
    return Array.isArray(parsed) ? parsed.filter(isNamedKey) : [];
  }

  /// Which key is selected, or null when none is. A dangling id (the key was
  /// removed in another tab) reads as no selection rather than as a key that no
  /// longer exists.
  get selectedId(): string | null {
    const id = this.storage.getItem(this.selectionKey);
    if (id === null) return null;
    return this.list().some((k) => k.id === id) ? id : null;
  }
  set selectedId(id: string | null) {
    if (id === null) this.storage.removeItem(this.selectionKey);
    else this.storage.setItem(this.selectionKey, id);
  }

  /// The selected key's secret, or null when none is selected. This is the only
  /// accessor the channel code should reach for, and a null here means the
  /// console cannot reach a translator — there is no server key behind it.
  active(): string | null {
    const id = this.selectedId;
    return id === null ? null : (this.list().find((k) => k.id === id)?.key ?? null);
  }

  /// The selected key's name, for anywhere the console reports whose billing a
  /// session lands on.
  activeName(): string {
    const id = this.selectedId;
    return (id === null ? null : this.list().find((k) => k.id === id)?.name) ?? "No key";
  }

  /// Replace the whole list and selection at once, for a restore from the
  /// church's sealed backup (lib/keyVault.ts).
  ///
  /// Wholesale rather than key-by-key: what comes back is the picker state one
  /// machine had, and merging it into whatever this machine happens to hold
  /// would produce a list neither laptop ever chose, with a selection that
  /// could land billing on the wrong account. Entries that are not keys are
  /// dropped here, because this data has been to the network and back.
  restore(keys: unknown, selectedId: string | null): void {
    const list = Array.isArray(keys) ? keys.filter(isNamedKey) : [];
    this.storage.setItem(this.listKey, JSON.stringify(list));
    this.selectedId = list.some((k) => k.id === selectedId) ? selectedId : null;
  }

  add(name: string, key: string): NamedKey {
    const list = this.list();
    // Ids count up from the highest in use rather than from the length, so
    // adding after a removal can never collide with a surviving key.
    const nextId = list.reduce((max, k) => Math.max(max, Number(k.id) || 0), 0) + 1;
    const added: NamedKey = { id: String(nextId), name, key };
    this.storage.setItem(this.listKey, JSON.stringify([...list, added]));
    return added;
  }

  remove(id: string): void {
    this.storage.setItem(this.listKey, JSON.stringify(this.list().filter((k) => k.id !== id)));
    // Clears the selection rather than sliding to another key in the list:
    // never silently start billing an account nobody chose.
    if (this.storage.getItem(this.selectionKey) === id) this.selectedId = null;
  }
}

/// One simultaneous translation feed: a target language onto a chosen output
/// channel (e.g. English on Dante channel 1, Russian on channel 2). The desk
/// runs as many as the church lists — there is no fixed number of slots since
/// 2026-12-11 (Kyler's decision), and each one is its own live session billed
/// to the church's key.
///
/// No voice. The engine mimics the speaker; the `voiceId` a slot used to carry
/// belonged to the engines that offered a fixed neural voice, and went with
/// them (2026-08-20). A stored slot that still has one is read without it.
export interface Feed {
  /// Normally a code from GEMINI_TARGETS, but stored and read back AS IS. A
  /// code this build does not know — a synced row from a newer build that
  /// speaks a language this one does not — is the church's setting, not this
  /// laptop's to correct: reading it as the default and writing that back
  /// would sync a silent revert to every other machine. The store skips such
  /// a feed at Go Live and says so in the log; Settings shows the code and
  /// that it is not available here (see isGeminiTarget in lib/geminiLive.ts).
  targetLanguage: string;
  /// Encoded output channel: "device" | "m<n>" | "s<n>" (see outputChannels.ts).
  output: string;
}

/// The two-slot shape older builds store under `channelSlots`.
interface LegacySlot {
  enabled: boolean;
  targetLanguage: string;
  output: string;
}

/// The old "languages started on request" setting's default and maximum. An
/// older build read a missing number as 2 and clamped any number to 0…6, so
/// that is what a church carried over was actually running with.
const OLD_ON_DEMAND_DEFAULT = 2;
const OLD_ON_DEMAND_MAX = 6;
const clampOldLimit = (n: number): number => Math.max(1, Math.min(Math.round(n), OLD_ON_DEMAND_MAX));

/// How many feeds the old two-slot shape can carry.
const LEGACY_SLOTS = 2;

/// Storage keys this console no longer reads, deleted on load.
///
/// Removing the code that reads a value does not remove the value. Two of these
/// are live secrets sitting in the localStorage of every console that ever saved
/// one — including laptops since handed to someone else — and the rest are
/// settings that would silently outlive the features they configured.
///
/// - `operatorToken` — the shared operator passphrase (removed 2026-08-19).
/// - `openaiApiKey`, `openaiApiKeys`, `openaiApiKeyId` — the church's OpenAI
///   keys and selection, orphaned when the OpenAI engine went (2026-08-20).
/// - `translationEngine` — which engine to run, when there was a choice.
/// - `targetLanguageCode` — the OpenAI engine's single target language.
/// - `geminiTargetLanguage` — Gemini's single target, from before it ran
///   per-feed slots. Nothing read it for weeks while it still synced with the
///   church's config (consoleConfig.ts), so a stale value was being faithfully
///   carried to every new laptop and applied to nothing. Retired 2026-09-03.
/// - `interpreterInRoom` — the "someone also interprets out loud" switch, which
///   added a prose note to every session's setup. Retired 2026-12-11 (Kyler's
///   decision); proper echo protection is planned in its place. The
///   interpreter-bleed warning on the Live screen does not depend on it.
/// - `wifiSsid`, `wifiPassword` — the venue wifi for a second code on the
///   printed sheet. Retired 2026-12-11 (Kyler's decision). The password was
///   the guest network's key in plain text, so it is deleted from every
///   browser that loads this build, and a migration strips both keys from the
///   organizations' stored rows.
const RETIRED_KEYS = [
  "operatorToken",
  "openaiApiKey",
  "openaiApiKeys",
  "openaiApiKeyId",
  "translationEngine",
  "targetLanguageCode",
  "geminiTargetLanguage",
  "interpreterInRoom",
  "wifiSsid",
  "wifiPassword",
] as const;

/// What a console with nothing stored runs: one language, English, on the
/// whole output device — the same service the two-slot default gave, whose
/// second slot was off.
function defaultFeeds(): Feed[] {
  return [{ targetLanguage: "en", output: "device" }];
}

function sameFeeds(a: Feed[], b: Feed[]): boolean {
  return (
    a.length === b.length &&
    a.every((f, i) => f.targetLanguage === b[i]!.targetLanguage && f.output === b[i]!.output)
  );
}

const clampVolume = (value: number) => Math.max(0, Math.min(value, 1));
const clampLineCount = (value: number) => Math.max(1, Math.min(Math.round(value), 20));
const clampFloor = (value: number) =>
  Math.max(GATE_FLOOR_MIN_DB, Math.min(Math.round(value), GATE_FLOOR_MAX_DB));

export class Settings {
  /// The church's own named Gemini keys, and which one is selected. Selecting
  /// one is what makes the console usable at all — there is no other credential
  /// behind it, and since 2026-08-20 no other provider either.
  readonly geminiKeys: NamedKeyStore;

  // Built from the constructor parameter, not a field initializer: a field
  // initializer can run before the `storage` parameter property is assigned.
  //
  // `storage` is public because church accounts sync a subset of these keys
  // wholesale (see consoleConfig.ts), and enumerating them through forty typed
  // accessors would be a worse contract than naming the keys once.
  constructor(readonly storage: KeyValueStorage) {
    this.geminiKeys = new NamedKeyStore(storage, KEYS.geminiKeys, KEYS.geminiKeyId, KEYS.geminiKey);
    this.geminiKeys.migrate();
    for (const key of RETIRED_KEYS) storage.removeItem(key);
    // A console that had remote control switched on before it became always
    // on may have a device paired with it, and must not drop to the slow poll
    // that a console nothing has paired with gets (remoteControl.ts). The old
    // switch's value is read once and carried over. It is left in place, for
    // an older-build tab sharing this storage; the one-time flag is what stops
    // it undoing every later Unpair.
    if (storage.getItem(KEYS.remotePairedSeeded) === null) {
      if (storage.getItem(KEYS.remoteEnabled) === "1") storage.setItem(KEYS.remotePaired, "1");
      storage.setItem(KEYS.remotePairedSeeded, "1");
    }
  }

  /// Whether going live also opens a listener room for phones. Always, since
  /// 2026-12-11 (Kyler's decision): the switch is gone, and the Live screen's
  /// "Close room" closes it for one session without saving anything. The
  /// setter is a no-op, kept so callers written against the old switch still
  /// compile; the stored key stays synced for consoles on older builds.
  get listenersEnabled(): boolean {
    return true;
  }
  set listenersEnabled(_value: boolean) {
    // Nothing to save: phones are always on.
  }

  /// Whether this church had switched phones ON before phones became always
  /// on — read from the old switch's stored value, which this build never
  /// writes. It decides one thing only: whether a single whole-device feed
  /// plays through the output router (as it has since phones were switched
  /// on) or through the feed's own playback graph (as it always has for a
  /// church that never switched them on). Making phones always-on must not
  /// change what the ROOM hears in either kind of church; see
  /// planOutputRouting.
  get phonesWereSwitchedOn(): boolean {
    return this.storage.getItem(KEYS.listenersEnabled) === "true";
  }

  /// A room code the church keeps, instead of a fresh random one each service.
  ///
  /// The whole reason listener streaming still needs explaining from the front
  /// is that the code changes every time the console goes live, so the QR can
  /// only ever live on the console's screen. A church that sets one code here
  /// can print it — on the bulletin, on a sign by the door, on a card in the
  /// pew — and the sign keeps working every week without anyone touching it.
  ///
  /// Null (the default) keeps the old behaviour: a random code per session.
  /// The trade the church is making is real and belongs to them — a permanent
  /// code is a permanent guess target, and the exposure if guessed is hearing
  /// a service that is being broadcast to the room anyway.
  ///
  /// Stored normalized, so a code typed with lowercase or spaces is the same
  /// code the QR encodes; anything that isn't a valid code is refused rather
  /// than saved as something the console would silently ignore.
  get fixedRoomCode(): string | null {
    const raw = this.storage.getItem(KEYS.fixedRoomCode);
    return raw === null ? null : normalizeRoomCode(raw);
  }
  set fixedRoomCode(code: string | null) {
    const normalized = code === null ? null : normalizeRoomCode(code);
    if (normalized === null) this.storage.removeItem(KEYS.fixedRoomCode);
    else this.storage.setItem(KEYS.fixedRoomCode, normalized);
  }

  /// Whether a phone may ask for a language the desk is not running, which
  /// starts a new billed session for it (Settings → Phones & QR code, "Let
  /// phones choose any language"). Off, phones are offered only the
  /// languages the desk runs.
  ///
  /// OFF by default (Kyler's decision, 2026-12-11): every phone-started
  /// language is money, and phones are now on in every church, not only the
  /// ones that switched them on. So a church is asked, with the cost in front
  /// of it, before phones can start sessions. Nobody loses what they had: a
  /// church that had switched phones on under the old setting, and had not
  /// set the old "languages started on request" number to 0, starts ON.
  ///
  /// Stored in its own key once anyone has chosen here. Until then it is read
  /// from the old settings as above. The setter also keeps the old number's
  /// key in step for consoles on older builds: off writes "0"; on keeps a
  /// number above zero the church set, or removes the key (an older build
  /// then uses its default of 2).
  get phonesChooseLanguages(): boolean {
    const chosen = this.storage.getItem(KEYS.phonesChoose);
    if (chosen !== null) return chosen === "1";
    const old = this.oldOnDemandLimit();
    if (old === 0) return false;
    return this.phonesWereSwitchedOn;
  }
  set phonesChooseLanguages(value: boolean) {
    // The first choice on this build saves what the church carried over,
    // before the old key is rewritten under it.
    if (this.storage.getItem(KEYS.phonesChoose) === null) {
      const carried = this.oldSettingsCap();
      if (carried !== null && this.storage.getItem(KEYS.phonesChooseCapCarried) === null) {
        this.storage.setItem(KEYS.phonesChooseCapCarried, String(carried));
      }
    }
    this.storage.setItem(KEYS.phonesChoose, value ? "1" : "0");
    if (!value) this.storage.setItem(KEYS.onDemandLimit, "0");
    else if ((this.oldOnDemandLimit() ?? 0) <= 0) this.storage.removeItem(KEYS.onDemandLimit);
  }

  /// The most languages phones may start at once that this church carried
  /// over from an older build, or null when it carried nothing — a church
  /// that turns the switch on itself gets the console's machine-based
  /// ceiling alone. The ceiling never goes above this (AppStore.onDemandLimit),
  /// so upgrading cannot raise a church's spend.
  ///
  /// What it carried: the old "languages started on request" number when it
  /// set one above zero (clamped to that setting's old maximum, 6); or, for a
  /// church that had phones switched on and never set the number, the old
  /// default of 2 — the number it was in fact running with. Read from the
  /// saved copy once the switch has been touched here (see the setter).
  get phonesChooseCap(): number | null {
    const saved = this.storage.getItem(KEYS.phonesChooseCapCarried);
    if (saved !== null) {
      const n = Number(saved);
      if (Number.isFinite(n) && n > 0) return clampOldLimit(n);
    }
    if (this.storage.getItem(KEYS.phonesChoose) === null) return this.oldSettingsCap();
    // Chosen here with nothing carried: only a number an older-build tab has
    // set since (above zero) still counts.
    const old = this.oldOnDemandLimit();
    return old !== null && old > 0 ? clampOldLimit(old) : null;
  }

  /// The cap the old settings imply, before anything was chosen here.
  private oldSettingsCap(): number | null {
    const old = this.oldOnDemandLimit();
    if (old !== null) return old > 0 ? clampOldLimit(old) : null;
    return this.phonesWereSwitchedOn ? OLD_ON_DEMAND_DEFAULT : null;
  }

  /// The old number as stored, rounded, or null when absent or unreadable.
  private oldOnDemandLimit(): number | null {
    const raw = this.storage.getItem(KEYS.onDemandLimit);
    if (raw === null) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : null;
  }

  get inputDeviceId(): string | null {
    return this.storage.getItem(KEYS.inputDevice);
  }
  set inputDeviceId(id: string | null) {
    if (id === null) this.storage.removeItem(KEYS.inputDevice);
    else this.storage.setItem(KEYS.inputDevice, id);
  }

  /// Which input channel of the interface carries the feed. null = use the
  /// device's default down-mix; 0-based index selects a single mono channel.
  get inputChannel(): number | null {
    const raw = this.storage.getItem(KEYS.inputChannel);
    if (raw === null) return null;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  set inputChannel(index: number | null) {
    if (index === null) this.storage.removeItem(KEYS.inputChannel);
    else this.storage.setItem(KEYS.inputChannel, String(index));
  }

  get outputDeviceId(): string | null {
    return this.storage.getItem(KEYS.outputDevice);
  }
  set outputDeviceId(id: string | null) {
    if (id === null) this.storage.removeItem(KEYS.outputDevice);
    else this.storage.setItem(KEYS.outputDevice, id);
  }

  /// Output fader position the console opens at each service (0…1 on the dB
  /// fader, see faderToGain). Default full. A browser that only has the old
  /// linear volume is read through linearVolumeToFader, so the level it plays
  /// at survives the change of fader.
  get defaultVolume(): number {
    const legacyRaw = this.storage.getItem(KEYS.defaultVolume);
    const legacyParsed = legacyRaw === null ? Number.NaN : Number(legacyRaw);
    const legacy = Number.isFinite(legacyParsed) ? clampVolume(legacyParsed) : null;
    const raw = this.storage.getItem(KEYS.outputFader);
    const parsed = raw === null ? Number.NaN : Number(raw);
    if (Number.isFinite(parsed)) {
      const position = clampVolume(parsed);
      // This build always writes the pair together, so a legacy value that
      // no longer matches the fader was written since by an older build (a
      // stale tab, another laptop) — the newer of the two, so it wins.
      if (legacy === null || Math.abs(faderToLinearVolume(position) - legacy) < 1e-6) return position;
    }
    return legacy === null ? 1 : linearVolumeToFader(legacy);
  }
  set defaultVolume(value: number) {
    const position = clampVolume(value);
    this.storage.setItem(KEYS.outputFader, String(position));
    this.storage.setItem(KEYS.defaultVolume, String(faderToLinearVolume(position)));
  }

  /// The date of the newest release note this console has been shown, or null
  /// if nobody here has ever opened them. Stored as the note's own ISO date
  /// rather than a boolean, so shipping a NEW note re-raises the dot without
  /// needing a migration or a version number to compare against.
  get notesSeenDate(): string | null {
    return this.storage.getItem(KEYS.notesSeen);
  }
  set notesSeenDate(date: string | null) {
    if (date === null) this.storage.removeItem(KEYS.notesSeen);
    else this.storage.setItem(KEYS.notesSeen, date);
  }

  /// Whether the first-run walkthrough has been shown on THIS machine.
  ///
  /// Deliberately not synced with the church's configuration: the tour teaches
  /// a person, not a desk. A volunteer opening the console on a laptop that
  /// has never run it should get the walkthrough even though the church
  /// finished setting up months ago.
  get tourSeen(): boolean {
    return this.storage.getItem(KEYS.tourSeen) === "1";
  }
  set tourSeen(value: boolean) {
    if (value) this.storage.setItem(KEYS.tourSeen, "1");
    else this.storage.removeItem(KEYS.tourSeen);
  }

  /// Whether `churchId` keeps a transcript of its sessions on THIS laptop
  /// (lib/transcripts.ts); null is a console without accounts. Off unless that
  /// organization chose it: a laptop is shared, and one organization's choice
  /// must not write down another's words. Not synced either, because it is a
  /// decision about what sits on one machine's disk.
  savesTranscripts(churchId: string | null): boolean {
    return this.storage.getItem(`${KEYS.saveTranscripts}.${churchId ?? "local"}`) === "1";
  }
  setSavesTranscripts(churchId: string | null, on: boolean): void {
    const key = `${KEYS.saveTranscripts}.${churchId ?? "local"}`;
    if (on) this.storage.setItem(key, "1");
    else this.storage.removeItem(key);
  }

  /// "Turn sharing off" was pressed for `churchId` and the server has not
  /// confirmed it. Kept across a reload: it has to be asked for again, and
  /// nothing may be sent meanwhile.
  sharingOffPending(churchId: string): boolean {
    return this.offOwedUnsaved.has(churchId) || this.storage.getItem(`${KEYS.sharingOffPending}.${churchId}`) === "1";
  }
  setSharingOffPending(churchId: string, pending: boolean): void {
    const key = `${KEYS.sharingOffPending}.${churchId}`;
    this.offOwedUnsaved.delete(churchId);
    if (!pending) return this.storage.removeItem(key);
    try {
      this.storage.setItem(key, "1");
    } catch {
      this.offOwedUnsaved.add(churchId);
    }
  }
  /// For a browser too full to write it down: owed until this page closes.
  private readonly offOwedUnsaved = new Set<string>();

  /// How many caption lines to keep on screen (feeds CaptionBuffer). Default 6,
  /// clamped to 1…20 on both read and write.
  get captionLineCount(): number {
    const raw = this.storage.getItem(KEYS.captionLineCount);
    if (raw === null) return 6;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampLineCount(parsed) : 6;
  }
  set captionLineCount(value: number) {
    this.storage.setItem(KEYS.captionLineCount, String(clampLineCount(value)));
  }

  /// Operator-authored terminology guidance for the Gemini engine — religious
  /// register, name renderings, scripture-reference handling. Sent as the
  /// session's systemInstruction; null (default) sends the plain setup.
  get geminiGlossary(): string | null {
    const raw = this.storage.getItem(KEYS.geminiGlossary);
    return raw && raw.trim() ? raw : null;
  }
  set geminiGlossary(value: string | null) {
    if (value === null || !value.trim()) {
      this.storage.removeItem(KEYS.geminiGlossary);
      // A name without content is a lie in the UI ("glossary.md loaded" over
      // an empty instruction), so the two clear together.
      this.storage.removeItem(KEYS.geminiGlossaryName);
    } else {
      this.storage.setItem(KEYS.geminiGlossary, value);
    }
  }

  /// The Live translate model saved for this console, or null when nothing
  /// allowlisted is stored.
  ///
  /// Null — absent, blank, or an id this build does not know — means "use the
  /// deployment default". An unknown id is left in storage: it may be a newer
  /// build's choice, and writing the default back would sync that revert to
  /// every other machine. The setter only writes an allowlisted id, and
  /// clears the key when handed null or anything else.
  get geminiLiveModel(): GeminiLiveModelId | null {
    return allowlistedGeminiLiveModel(this.storage.getItem(KEYS.geminiLiveModel));
  }
  set geminiLiveModel(value: string | null) {
    const id = value === null ? null : allowlistedGeminiLiveModel(value);
    if (id === null) this.storage.removeItem(KEYS.geminiLiveModel);
    else this.storage.setItem(KEYS.geminiLiveModel, id);
  }

  /// Filename the glossary was loaded from, for the Settings state line.
  get geminiGlossaryName(): string | null {
    return this.storage.getItem(KEYS.geminiGlossaryName);
  }
  set geminiGlossaryName(value: string | null) {
    if (value === null) this.storage.removeItem(KEYS.geminiGlossaryName);
    else this.storage.setItem(KEYS.geminiGlossaryName, value);
  }

  /// Optional list of 0–3 languages usually spoken on stage, sent as a soft
  /// hint in Gemini Live's systemInstruction. Unknown codes are preserved as
  /// stored (same rule as `feeds`) so a synced config from a newer build is
  /// never silently stripped and written back.
  get roomLanguages(): string[] {
    const raw = this.storage.getItem(KEYS.roomLanguages);
    if (raw === null) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return normalizeRoomLanguages(parsed.filter((v): v is string => typeof v === "string"));
  }
  set roomLanguages(codes: readonly string[]) {
    // An empty list is stored as "[]", not removed: a row with no such key was
    // written by a build that does not know the setting, and account sync has
    // to tell that apart from a church that chose Auto-detect.
    this.storage.setItem(KEYS.roomLanguages, JSON.stringify(normalizeRoomLanguages(codes)));
  }

  /// Input gate floor in dBFS: capture below this level is silenced before it
  /// reaches the translation engine. null = gate off (the default — a gate the
  /// operator didn't ask for is a way to silently lose quiet speech).
  ///
  /// The slider's bottom position (GATE_FLOOR_MIN_DB) IS the Off position, so
  /// a floor at or below it normalizes to null on both read and write — a
  /// stored "-80" must never read back as an engaged gate the slider renders
  /// as Off.
  get inputFloorDb(): number | null {
    const raw = this.storage.getItem(KEYS.inputFloorDb);
    if (raw === null) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return null;
    const clamped = clampFloor(parsed);
    return clamped <= GATE_FLOOR_MIN_DB ? null : clamped;
  }
  set inputFloorDb(value: number | null) {
    const clamped = value === null ? null : clampFloor(value);
    if (clamped === null || clamped <= GATE_FLOOR_MIN_DB) {
      this.storage.removeItem(KEYS.inputFloorDb);
    } else {
      this.storage.setItem(KEYS.inputFloorDb, String(clamped));
    }
  }

  /// Whether this console accepts a paired remote. Always, since 2026-12-11
  /// (Kyler's decision): the switch is gone, and what keeps a stranger out is
  /// the pairing key, shown only in Settings and blurred until clicked. The
  /// setter is a no-op; the stored key from the old switch is read once on
  /// load, as "a device may be paired" (see the constructor), and left alone.
  get remoteEnabled(): boolean {
    return true;
  }
  set remoteEnabled(_value: boolean) {
    // Nothing to save: remote control is always on.
  }

  /// Whether a device has ever paired with this console (since its last
  /// Unpair). Until one has, the control room polls slowly.
  get remotePaired(): boolean {
    return this.storage.getItem(KEYS.remotePaired) === "1";
  }
  set remotePaired(value: boolean) {
    if (value) this.storage.setItem(KEYS.remotePaired, "1");
    else this.storage.removeItem(KEYS.remotePaired);
  }

  /// The rendezvous code the remote surface finds this console on.
  ///
  /// Its own room, never the listener room, for one reason that decides the
  /// whole design: the remote has to be able to press Go Live, and the listener
  /// room does not exist until the console is already live. Minted once and
  /// kept, so a paired device reconnects after a sleep without being re-paired.
  ///
  /// Unlike the listener code this is never printed, read aloud or put on a
  /// sign — it only ever travels inside the pairing QR — so it is not a secret
  /// but it is also not public, and nothing about the surface depends on a
  /// person being able to read it out.
  get remoteRoom(): string {
    const kept = this.storage.getItem(KEYS.remoteRoom);
    if (kept !== null) {
      const normalized = normalizeRoomCode(kept);
      if (normalized !== null) return normalized;
    }
    const room = generateRoomCode();
    this.storage.setItem(KEYS.remoteRoom, room);
    return room;
  }

  /// The pairing key a remote proves it holds. Minted on first read, alongside
  /// the room; see lib/remoteAuth.ts for why it never crosses the wire.
  get remoteKey(): string {
    const kept = this.storage.getItem(KEYS.remoteKey);
    if (kept !== null && isValidRemoteKey(kept)) return kept;
    const key = generateRemoteKey();
    this.storage.setItem(KEYS.remoteKey, key);
    return key;
  }

  /// Unpair every device at once.
  ///
  /// The ROOM is kept and only the key rotates. Rotating both would work, but
  /// the room is the only thing a console can be found on and keeping it stable
  /// means a re-pair is one scan rather than a scan plus whatever the old
  /// device does when the room it remembers goes quiet forever.
  ///
  /// One key for all devices is the whole revocation model — see remoteAuth.ts.
  rotateRemoteKey(): string {
    const key = generateRemoteKey();
    this.storage.setItem(KEYS.remoteKey, key);
    return key;
  }

  /// A fresh control room, for the one case the stable room cannot survive:
  /// another console holds it. Unpairing keeps the room on purpose (above), so
  /// without this there is no way off a code somebody else claimed. The key
  /// rotates with it — a device that knew the old room is re-paired anyway.
  rotateRemoteRoom(): string {
    const room = generateRoomCode();
    this.storage.setItem(KEYS.remoteRoom, room);
    this.rotateRemoteKey();
    return room;
  }

  /// The languages the desk runs, in order. May be empty — a church that
  /// removed every language gets a line in the log at Go Live rather than a
  /// language it did not choose.
  ///
  /// Read from `feeds`, or — on a console that has never stored one, or whose
  /// church row was written by an older build — from the old two-slot
  /// `channelSlots` (its enabled slots). An older console changing
  /// `channelSlots` after this build wrote both is detected the way the
  /// volume pair is (defaultVolume): the slots no longer match the first two
  /// feeds this build wrote, so they were written since, and win for those
  /// first two places; any feeds past them are kept.
  get feeds(): Feed[] {
    const legacy = this.legacyFeeds();
    const raw = this.storage.getItem(KEYS.feeds);
    let stored: Feed[] | null = null;
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          stored = parsed.flatMap((entry) => {
            if (typeof entry !== "object" || entry === null) return [];
            const e = entry as { language?: unknown; output?: unknown };
            if (typeof e.language !== "string" || !e.language) return [];
            return [
              {
                targetLanguage: e.language,
                output: typeof e.output === "string" && e.output ? e.output : "device",
              },
            ];
          });
        }
      } catch {
        // Corrupt JSON: as if nothing were stored.
      }
    }
    if (stored === null) return legacy === null ? defaultFeeds() : dedupe(legacy);
    // Not for an empty list, which leaves the old slots as they were (see the
    // setter): there is nothing of this build's for them to disagree with.
    if (legacy !== null && stored.length > 0 && !sameFeeds(legacy, stored.slice(0, LEGACY_SLOTS))) {
      // An older build changed the slots after this one wrote them: its two
      // places are the newer word.
      return dedupe([...legacy, ...stored.slice(LEGACY_SLOTS)]);
    }
    return dedupe(stored);
  }
  set feeds(feeds: Feed[]) {
    // Written field by field, not spread: an object carrying extra properties
    // must not be stored with them and outlive the code that dropped them.
    const list = dedupe(feeds).map(({ targetLanguage, output }) => ({ targetLanguage, output }));
    this.storage.setItem(
      KEYS.feeds,
      JSON.stringify(list.map(({ targetLanguage, output }) => ({ language: targetLanguage, output }))),
    );
    // The first two again, in the old shape, for older consoles. Left alone
    // with no feeds at all: an older build forces slot 1 on, and the slots it
    // last had are as true as any it could be handed.
    if (list.length === 0) return;
    const previous = this.legacySlots();
    const slots: LegacySlot[] = [0, 1].map((i) => {
      const feed = list[i];
      if (feed) return { enabled: true, targetLanguage: feed.targetLanguage, output: feed.output };
      const kept = previous?.[i];
      return {
        enabled: false,
        targetLanguage: kept?.targetLanguage ?? "ru",
        output: kept?.output ?? "device",
      };
    });
    this.storage.setItem(KEYS.channelSlots, JSON.stringify(slots));
  }

  /// The old `channelSlots` as stored, normalised as an older build read it
  /// (slot 1 forced on), or null when there is none.
  private legacySlots(): LegacySlot[] | null {
    const raw = this.storage.getItem(KEYS.channelSlots);
    if (!raw) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    const slots: LegacySlot[] = [
      { enabled: true, targetLanguage: "en", output: "device" },
      { enabled: false, targetLanguage: "ru", output: "device" },
    ];
    parsed.slice(0, LEGACY_SLOTS).forEach((entry, i) => {
      if (typeof entry !== "object" || entry === null) return;
      const e = entry as Partial<LegacySlot>;
      const slot = slots[i]!;
      if (typeof e.enabled === "boolean") slot.enabled = e.enabled;
      if (typeof e.targetLanguage === "string" && e.targetLanguage) slot.targetLanguage = e.targetLanguage;
      if (typeof e.output === "string" && e.output) slot.output = e.output;
    });
    slots[0]!.enabled = true;
    return slots;
  }

  /// The enabled old slots as feeds, or null when none are stored.
  private legacyFeeds(): Feed[] | null {
    const slots = this.legacySlots();
    return slots === null
      ? null
      : slots.filter((s) => s.enabled).map(({ targetLanguage, output }) => ({ targetLanguage, output }));
  }
}

/// One feed per language: a second session in the same language would bill
/// twice for one sermon, and the phones' menu could only offer it once. The
/// first wins, which is the one the operator listed first.
function dedupe(feeds: Feed[]): Feed[] {
  const seen = new Set<string>();
  return feeds.filter((f) => (seen.has(f.targetLanguage) ? false : (seen.add(f.targetLanguage), true)));
}

function normalizeRoomLanguages(codes: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of codes) {
    const code = raw.trim();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
    if (out.length >= MAX_ROOM_LANGUAGES) break;
  }
  return out;
}
