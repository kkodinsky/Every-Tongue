/// The part of a console's setup that belongs to the CHURCH rather than to the
/// laptop it was typed into.
///
/// PRODUCT.md's operator "is sometimes not the same person two weeks running",
/// and every setting today lives in one browser's localStorage — so a new
/// volunteer on a new machine starts from an empty console an hour before a
/// service. Signing in should hand them the desk as the last person left it.
///
/// Three things are deliberately NOT synced:
///
/// - **Secrets.** The church's provider API keys are not in this blob and must
///   never be added to it. They are the credentials this table would otherwise
///   let anyone with read access collect, and a key still goes straight from
///   the browser to the provider.
///
///   Since 2026-08-31 a church can OPT IN to carrying them between machines
///   anyway, and it does not go through here: the browser seals them under a
///   passphrase this deployment never receives and stores the ciphertext in
///   `console_keys`, a separate table for a separate sensitivity (see
///   lib/keyVault.ts). What travels is bytes nobody on this side can open,
///   which is a different thing from a synced setting and is kept in a
///   different place so it stays different.
///
///   The church's guest wifi password was here from 2026-10-26, for the
///   printed sheet's wifi code. The wifi left the sheet on 2026-12-11 and its
///   keys left this list with it (see RETIRED_KEYS in settings.ts, and the
///   migration that strips them from stored rows).
/// - **Device ids.** `inputDeviceId` is a browser-scoped identifier: the same
///   interface has a different id in a different browser, and on a different
///   laptop it names nothing at all. Syncing it would point a fresh machine at
///   a device that does not exist and call it configured.
/// - **Anything the console derives.** Probed channel counts and the like are
///   re-measured on the machine that will use them.

import type { KeyValueStorage } from "./settings";

/// Storage keys that describe how this church runs a service, and mean the same
/// thing on any machine. Listed explicitly rather than derived by excluding
/// secrets: a future setting that happens to hold a credential should have to
/// be added here on purpose, not synced because nobody remembered to exclude it.
///
/// `translationEngine` and `targetLanguageCode` were dropped on 2026-08-20 with
/// the OpenAI engine, and `geminiTargetLanguage` on 2026-09-03 (the per-feed
/// slots had replaced it; nothing read it), and `interpreterInRoom`,
/// `wifiSsid` and `wifiPassword` on 2026-12-11 with their settings. A church row written before then
/// still carries them; applyConfig only applies keys on this list, so the stale
/// values are ignored on the way in, and Settings deletes them locally on load
/// (RETIRED_KEYS). That is the contract for retiring any key here: remove it
/// from this list, add it to RETIRED_KEYS, and older laptops' rows sort
/// themselves out.
export const SYNCED_KEYS = [
  // The desk's languages as a list (since 2026-12-11), and the same list's
  // first two in the old two-slot shape for consoles on older builds. They
  // move as a pair — see FEEDS_PAIR.
  "feeds",
  "channelSlots",
  "geminiGlossary",
  "geminiGlossaryName",
  // Optional 0–3 spoken-language hints for the translator (not a secret),
  // shared across the organization's laptops like the glossary.
  "roomLanguages",
  // Which Live translate model this church runs. Not a secret — it is a model
  // id — and a second laptop should open the same one. Absent on a church row
  // from before the picker means the deployment default, which is what that
  // church was already running.
  "geminiLiveModel",
  "listenersEnabled",
  "fixedRoomCode",
  // Whether phones may start languages the desk is not running ("0" is off).
  // Spendable on the church's own key, and a decision about how this church
  // runs a service rather than about this laptop — a volunteer on a different
  // machine must not silently reopen what the church deliberately closed.
  "onDemandFeedLimit",
  // "Let phones choose any language" as chosen on this build ("1"/"0"); the
  // number above is kept in step for older builds and caps the ceiling.
  "phonesChooseLanguages",
  // The cap a church carried over from the old number (Settings
  // .phonesChooseCap). Synced because it is the church's spending limit, like
  // the number it came from: a second laptop must not lift it.
  "phonesChooseCapCarried",
  "captionLineCount",
  "defaultVolume",
  "outputFader",
  "inputFloorDb",
  // Which channel of the interface carries the desk's send. Kept because the
  // wiring is the church's, not the laptop's — and Setup's sound-in step
  // demands meter proof before it calls the input done, so a machine with a
  // different interface cannot quietly inherit a wrong channel.
  "inputChannel",
] as const;

/// The output volume, written as a pair: the dB fader position and the same
/// level as the old linear gain, for consoles on an older build. A merge that
/// took one from this browser and the other from the row would leave the two
/// builds playing different levels, so they move together.
const VOLUME_PAIR = ["outputFader", "defaultVolume"] as const;
const isVolumeKey = (key: string): boolean => (VOLUME_PAIR as readonly string[]).includes(key);

/// The languages, written as a pair for the same reason as the volume: a
/// merge that took the list from one side and the old slots from the other
/// would read as an older build's edit (Settings.feeds) and rewrite the list.
const FEEDS_PAIR = ["feeds", "channelSlots"] as const;
const isFeedsKey = (key: string): boolean => (FEEDS_PAIR as readonly string[]).includes(key);

export type ConsoleConfig = Record<string, string>;

/// Everything syncable that this browser currently holds. Absent keys are
/// omitted rather than written as null, so a console that has never set a
/// value cannot overwrite one another machine did set.
export function snapshotConfig(storage: KeyValueStorage): ConsoleConfig {
  const config: ConsoleConfig = {};
  for (const key of SYNCED_KEYS) {
    const value = storage.getItem(key);
    if (value !== null) config[key] = value;
  }
  return config;
}

/// What the church's row says, in the shape snapshotConfig would give after
/// applyConfig wrote it — the setup this browser can call confirmed. Keys this
/// build does not sync (a retired one an older build still writes) are left
/// out, so they never count as a difference worth a write.
export function confirmedConfig(config: unknown): ConsoleConfig {
  const record = typeof config === "object" && config !== null ? (config as Record<string, unknown>) : {};
  const confirmed: ConsoleConfig = {};
  for (const key of SYNCED_KEYS) {
    const value = record[key];
    if (typeof value === "string") confirmed[key] = value;
  }
  return confirmed;
}

/// Write a church's stored configuration into this browser.
///
/// Only keys in the allowlist are applied, and only string values: this data
/// arrives from the network, and the console must not be steerable into
/// writing arbitrary localStorage keys by a malformed or hostile row. A key
/// missing from the config is REMOVED locally, so the church's setup is what
/// the browser ends up with — not the church's setup layered over whatever the
/// last volunteer left behind.
export function applyConfig(storage: KeyValueStorage, config: unknown): void {
  const record = typeof config === "object" && config !== null ? (config as Record<string, unknown>) : {};
  const keepFeeds = typeof record["feeds"] !== "string" && rowAgreesWithLocalFeeds(storage, record["channelSlots"]);
  // The same for the phones switch, which an older build cannot carry either:
  // a row without it keeps this browser's choice (and its carried cap) while
  // the old number in the row says the same thing — "0" for off, anything
  // else for on. An older build that changed the number changed the answer.
  const localChoice = storage.getItem("phonesChooseLanguages");
  const keepChoice =
    typeof record["phonesChooseLanguages"] !== "string" &&
    localChoice !== null &&
    (record["onDemandFeedLimit"] === "0") === (localChoice === "0");
  for (const key of SYNCED_KEYS) {
    const value = record[key];
    if (typeof value === "string") storage.setItem(key, value);
    else if (key === "feeds" && keepFeeds) continue;
    else if ((key === "phonesChooseLanguages" || key === "phonesChooseCapCarried") && keepChoice) continue;
    else storage.removeItem(key);
  }
}

/// A row with no `feeds` was written by an older build, which knows only the
/// two slots. When those slots still say what this browser's list says in its
/// first two places, the older build changed nothing about the languages, and
/// the list's third language onwards must not vanish because it could not
/// carry them. When they differ, the older build's edit stands (Settings.feeds
/// then reads the slots).
function rowAgreesWithLocalFeeds(storage: KeyValueStorage, rowSlots: unknown): boolean {
  const local = storage.getItem("feeds");
  if (local === null || typeof rowSlots !== "string") return false;
  try {
    const feeds = JSON.parse(local) as unknown;
    const slots = JSON.parse(rowSlots) as unknown;
    if (!Array.isArray(feeds) || !Array.isArray(slots)) return false;
    const pair = (language: unknown, output: unknown) =>
      `${String(language)}|${typeof output === "string" && output ? output : "device"}`;
    const want = feeds
      .slice(0, 2)
      .map((f) => pair((f as { language?: unknown }).language, (f as { output?: unknown }).output));
    const have = slots
      .slice(0, 2)
      .filter((s, i) => i === 0 || (s as { enabled?: unknown }).enabled === true)
      .map((s) => pair((s as { targetLanguage?: unknown }).targetLanguage, (s as { output?: unknown }).output));
    return want.length === have.length && want.every((w, i) => w === have[i]);
  } catch {
    return false;
  }
}

/// Which church this browser's room languages were last confirmed for. Local,
/// never synced: it only says whose value the one in storage is.
const ROOM_LANGUAGES_CHURCH = "roomLanguagesChurch";

/// Record that `churchId`'s row holds `config`. A row without room languages
/// clears the record, so what this browser holds next is nobody's until it is
/// confirmed again.
export function noteRoomLanguages(storage: KeyValueStorage, churchId: string, config: ConsoleConfig): void {
  if (typeof config["roomLanguages"] === "string") storage.setItem(ROOM_LANGUAGES_CHURCH, churchId);
  else storage.removeItem(ROOM_LANGUAGES_CHURCH);
}

/// Whether a church's row lost its room languages to a console on an older
/// build, which rewrites the whole row with only the keys it knows. A build
/// that knows the setting always writes it once it has been set ("[]" when
/// cleared), so a key this church's row had and now lacks was dropped, not
/// chosen. Kept in storage rather than memory because the usual case is a
/// laptop opened the next Sunday; tied to the church so one organization's
/// languages never reach another's row.
export function roomLanguagesDropped(storage: KeyValueStorage, churchId: string, remote: ConsoleConfig): boolean {
  return typeof remote["roomLanguages"] !== "string" && storage.getItem(ROOM_LANGUAGES_CHURCH) === churchId;
}

/// Whether two snapshots describe the same setup — the guard that keeps an
/// idle console from writing to the server on every store update. Key order is
/// fixed by SYNCED_KEYS, so this is an honest comparison rather than a
/// stringify that could differ on ordering alone.
export function configsEqual(a: ConsoleConfig, b: ConsoleConfig): boolean {
  return changedKeys(a, b).length === 0;
}

/// The keys whose value differs between two snapshots — what this browser has
/// changed since the server last confirmed it, when `before` is that
/// confirmation. Lets a pull keep local edits instead of flattening them.
///
/// The volume fields come as a pair, and so do the languages: an edit to
/// either of a pair makes both pending.
export function changedKeys(before: ConsoleConfig, after: ConsoleConfig): string[] {
  const changed: string[] = SYNCED_KEYS.filter((key) => before[key] !== after[key]);
  if (changed.some(isVolumeKey)) {
    for (const key of VOLUME_PAIR) if (!changed.includes(key)) changed.push(key);
  }
  if (changed.some(isFeedsKey)) {
    for (const key of FEEDS_PAIR) if (!changed.includes(key)) changed.push(key);
  }
  return changed;
}
