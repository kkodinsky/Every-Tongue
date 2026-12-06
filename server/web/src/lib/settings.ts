import { faderToLinearVolume, linearVolumeToFader } from "./audioMath";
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
  tourSeen: "tourSeen",
  notesSeen: "notesSeenDate",
  channelSlots: "channelSlots",
  inputFloorDb: "inputFloorDb",
  geminiKey: "geminiApiKey",
  geminiKeys: "geminiApiKeys",
  geminiKeyId: "geminiApiKeyId",
  geminiGlossary: "geminiGlossary",
  geminiGlossaryName: "geminiGlossaryName",
  interpreterInRoom: "interpreterInRoom",
  /// Which Live translate model a session opens. Absent means the deployment
  /// default (Gemini 4 unless VITE_GEMINI_LIVE_MODEL names another allowlisted id).
  geminiLiveModel: "geminiLiveModel",
  listenersEnabled: "listenersEnabled",
  fixedRoomCode: "fixedRoomCode",
  wifiSsid: "wifiSsid",
  wifiPassword: "wifiPassword",
  onDemandLimit: "onDemandFeedLimit",
  // The paired-remote trio. DELIBERATELY ABSENT from consoleConfig's
  // SYNCED_KEYS, and it must stay that way: pairing is an agreement between two
  // specific devices, so carrying the key to a fresh laptop would let an iPad
  // paired weeks ago drive a console nobody in the room paired it with. A
  // church that moves machines re-scans the code, which takes one tap at the
  // desk and is the honest amount of work for what it authorises.
  remoteEnabled: "remoteEnabled",
  remoteRoom: "remoteRoom",
  remoteKey: "remoteKey",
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
/// channel. The church runs two of these today (e.g. English on Dante channel
/// 1, Russian on channel 2). Slot 0 is always on; slot 1 is opt-in, so the
/// single-language setup keeps working unchanged.
///
/// No voice. The engine mimics the speaker; the `voiceId` a slot used to carry
/// belonged to the engines that offered a fixed neural voice, and went with
/// them (2026-08-20). A stored slot that still has one is read without it.
export interface ChannelSlot {
  enabled: boolean;
  /// Normally a code from GEMINI_TARGETS, but stored and read back AS IS. A
  /// code this build does not know — a synced row from a newer build that
  /// speaks a language this one does not — is the church's setting, not this
  /// laptop's to correct: reading it as the default and writing that back
  /// would sync a silent revert to every other machine. The store skips such
  /// a slot at Go Live and says so in the log; Settings shows the code and
  /// that it is not available here (see isGeminiTarget in lib/geminiLive.ts).
  targetLanguage: string;
  /// Encoded output channel: "device" | "m<n>" | "s<n>" (see outputChannels.ts).
  output: string;
}

export const SLOT_COUNT = 2;

/// The most extra feeds a congregant's phone may cause to be started, over and
/// above the operator's configured slots.
///
/// A hard ceiling on the ceiling. Each on-demand feed is another Gemini Live
/// socket, another capture of the input device, and another AudioContext on the
/// booth laptop; six plus the two slots is eight simultaneous sessions, which is
/// past what a volunteer's machine will carry gracefully and well past what any
/// congregation has ever needed at once. An operator who reaches for a number
/// beyond this wants a second console, not a bigger slider.
export const ON_DEMAND_LIMIT_MAX = 6;

/// What a church gets without choosing.
///
/// TWO, not zero. Zero would ship the feature switched off, and the Sunday it
/// was built for — the visiting family nobody anticipated — would go exactly as
/// it went before, because the operator would first have to know the setting
/// existed. Two is a visiting family and one more, and it can only ever run in a
/// church that has already turned listener streaming on, which is itself off by
/// default and switched on deliberately. So the church paying for these sessions
/// has already decided that phones in the pews matter.
///
/// It is also bounded by the same number as the configured slots, which makes
/// the worst case easy for the booth to hold in their head: at most twice the
/// billing they already understand.
export const ON_DEMAND_LIMIT_DEFAULT = 2;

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
const RETIRED_KEYS = [
  "operatorToken",
  "openaiApiKey",
  "openaiApiKeys",
  "openaiApiKeyId",
  "translationEngine",
  "targetLanguageCode",
  "geminiTargetLanguage",
] as const;

function defaultSlots(): ChannelSlot[] {
  return [
    { enabled: true, targetLanguage: "en", output: "device" },
    { enabled: false, targetLanguage: "ru", output: "device" },
  ];
}

const clampOnDemand = (value: number) =>
  Math.max(0, Math.min(Math.round(value), ON_DEMAND_LIMIT_MAX));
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
  }

  /// Whether going live also opens a listener room for phones. Off by default
  /// and switched on deliberately: listener streaming is additive, but a church
  /// that has not set it up should never have a room quietly open during a
  /// service.
  get listenersEnabled(): boolean {
    return this.storage.getItem(KEYS.listenersEnabled) === "true";
  }
  set listenersEnabled(value: boolean) {
    if (value) this.storage.setItem(KEYS.listenersEnabled, "true");
    else this.storage.removeItem(KEYS.listenersEnabled);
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

  /// The church wifi, so the printed sheet can carry a second QR that joins it.
  ///
  /// Listener audio goes phone-to-laptop across the local network, so a
  /// visitor on cellular hears nothing unless the deployment has a relay and
  /// this console is signed in (see listenerBroadcast). Getting them onto the
  /// wifi is therefore part of getting them the audio, and without this it is
  /// done by someone reading a password aloud across a foyer.
  ///
  /// A PASSWORD IN localStorage, deliberately, and it is worth being plain
  /// about what that is: the church's own guest wifi key, on the church's own
  /// sound-desk laptop, which the console then prints onto a sheet of paper
  /// meant to be pinned to a wall. Every one of those is more exposed than the
  /// browser store. Blank is the default and the feature simply does not appear
  /// — a church that would rather not do this does nothing.
  ///
  /// Both fields follow the church account like the other church settings
  /// (SYNCED_KEYS), the password included, stored readable in the church's row.
  get wifiSsid(): string | null {
    const raw = this.storage.getItem(KEYS.wifiSsid)?.trim();
    return raw ? raw : null;
  }
  ///
  /// Cleared is stored as "", not removed. The name follows the church account
  /// (consoleConfig.ts), and there "" means "this church took its wifi off the
  /// sheet" while an absent key means "never set here" — the difference between
  /// a removal that should reach the other laptops and a fresh laptop that must
  /// not erase theirs.
  set wifiSsid(ssid: string | null) {
    this.storage.setItem(KEYS.wifiSsid, ssid?.trim() ?? "");
  }

  /// NOT trimmed, unlike the SSID: a trailing space is a legal character in a
  /// wifi password, and silently eating one would print a QR that cannot join.
  get wifiPassword(): string {
    return this.storage.getItem(KEYS.wifiPassword) ?? "";
  }
  set wifiPassword(password: string) {
    if (password === "") this.storage.removeItem(KEYS.wifiPassword);
    else this.storage.setItem(KEYS.wifiPassword, password);
  }

  /// How many feeds a congregant's phone may cause to be started beyond the
  /// configured slots, at any one moment. 0 refuses on-demand languages
  /// entirely — phones then get exactly the slots, which is how this worked
  /// before 2026-08-30.
  ///
  /// A ceiling and not a budget: it bounds what runs SIMULTANEOUSLY, not what a
  /// service may start over its length. A feed that has been dropped frees its
  /// place, so a morning where four different visitors each ask for a different
  /// language at different times runs inside a limit of one.
  ///
  /// Stored as a plain integer, clamped on both read and write, because this
  /// number is spendable: it travels with the church's account (consoleConfig),
  /// and a corrupt or hand-edited value must resolve to something bounded
  /// rather than to a console that opens sockets until the key is exhausted.
  get onDemandFeedLimit(): number {
    const raw = this.storage.getItem(KEYS.onDemandLimit);
    if (raw === null) return ON_DEMAND_LIMIT_DEFAULT;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampOnDemand(parsed) : ON_DEMAND_LIMIT_DEFAULT;
  }
  set onDemandFeedLimit(value: number) {
    this.storage.setItem(KEYS.onDemandLimit, String(clampOnDemand(value)));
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

  /// Whether a human interpreter is speaking in the room alongside the console.
  ///
  /// Off by default, and it configures ONE thing: a sentence added to the
  /// session's systemInstruction asking the model not to re-translate what the
  /// interpreter has already said (INTERPRETER_INSTRUCTION). It changes nothing
  /// about capture, the gate, or routing, and it is not a fix — the fix is an
  /// aux send carrying only the speaker's mic, which is what the console tells
  /// the operator when it sees two languages on the input.
  ///
  /// Setup rather than an operating control: it takes effect at the next Go
  /// Live, because it is part of the session's setup message.
  get interpreterInRoom(): boolean {
    return this.storage.getItem(KEYS.interpreterInRoom) === "true";
  }
  set interpreterInRoom(value: boolean) {
    if (value) this.storage.setItem(KEYS.interpreterInRoom, "true");
    else this.storage.removeItem(KEYS.interpreterInRoom);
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

  /// Whether this console accepts a paired remote at all.
  ///
  /// OFF by default, and that is not timidity: a console that quietly listened
  /// for a control surface would be a console whose transport can be reached
  /// from a device the church never set up. A church that wants one turns it on
  /// and pairs a device, which is two deliberate acts.
  get remoteEnabled(): boolean {
    return this.storage.getItem(KEYS.remoteEnabled) === "1";
  }
  set remoteEnabled(value: boolean) {
    if (value) this.storage.setItem(KEYS.remoteEnabled, "1");
    else this.storage.removeItem(KEYS.remoteEnabled);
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

  /// The simultaneous translation feeds. Always returns exactly SLOT_COUNT
  /// slots with slot 0 forced enabled, so malformed/partial stored data can
  /// never leave the console with nothing to run.
  get channelSlots(): ChannelSlot[] {
    const raw = this.storage.getItem(KEYS.channelSlots);
    const slots = defaultSlots();
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          parsed.slice(0, SLOT_COUNT).forEach((entry, i) => {
            if (typeof entry !== "object" || entry === null) return;
            const e = entry as Partial<ChannelSlot>;
            const slot = slots[i]!;
            if (typeof e.enabled === "boolean") slot.enabled = e.enabled;
            if (typeof e.targetLanguage === "string" && e.targetLanguage) {
              slot.targetLanguage = e.targetLanguage;
            }
            if (typeof e.output === "string" && e.output) slot.output = e.output;
          });
        }
      } catch {
        // Corrupt JSON → defaults.
      }
    }
    slots[0]!.enabled = true;
    return slots;
  }
  set channelSlots(slots: ChannelSlot[]) {
    // Written field by field, not spread: a slot object that arrived carrying
    // extra properties (a `voiceId` from an older build, say) would otherwise
    // be stored with them and outlive the code that dropped them.
    const normalized = slots.slice(0, SLOT_COUNT).map(({ enabled, targetLanguage, output }) => ({
      enabled,
      targetLanguage,
      output,
    }));
    if (normalized[0]) normalized[0].enabled = true;
    this.storage.setItem(KEYS.channelSlots, JSON.stringify(normalized));
  }
}
