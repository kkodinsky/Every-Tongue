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
///   The one credential that IS here is the church's guest wifi password,
///   deliberately (2026-10-26): it is printed on the sheet the console makes
///   for the wall, so the row exposes nothing the foyer does not.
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
/// slots had replaced it; nothing read it). A church row written before then
/// still carries them; applyConfig only applies keys on this list, so the stale
/// values are ignored on the way in, and Settings deletes them locally on load
/// (RETIRED_KEYS). That is the contract for retiring any key here: remove it
/// from this list, add it to RETIRED_KEYS, and older laptops' rows sort
/// themselves out.
export const SYNCED_KEYS = [
  "channelSlots",
  "geminiGlossary",
  "geminiGlossaryName",
  // Whether the church runs a human interpreter on stage. A fact about how this
  // congregation holds a service, true on any laptop at the desk.
  "interpreterInRoom",
  // Which Live translate model this church runs. Not a secret — it is a model
  // id — and a second laptop should open the same one. Absent on a church row
  // from before the picker means the deployment default, which is what that
  // church was already running.
  "geminiLiveModel",
  "listenersEnabled",
  "fixedRoomCode",
  // How many languages phones may ask this church to start. Spendable on the
  // church's own key, and a decision about how this church runs a service
  // rather than about this laptop — a volunteer on a different machine must not
  // silently reopen a ceiling the church deliberately closed.
  "onDemandFeedLimit",
  "captionLineCount",
  "defaultVolume",
  "outputFader",
  "inputFloorDb",
  // Which channel of the interface carries the desk's send. Kept because the
  // wiring is the church's, not the laptop's — and Setup's sound-in step
  // demands meter proof before it calls the input done, so a machine with a
  // different interface cannot quietly inherit a wrong channel.
  "inputChannel",
  // The church wifi for the printed sheet. The password is a credential, and it
  // is here in a readable row on purpose (Kyler, 2026-10-26): it is the guest
  // network's key, printed on a sheet pinned to a wall, and a church should not
  // need the passphrase key backup to stop retyping it. They behave as ONE
  // value, never two — see WIFI_PAIR.
  "wifiSsid",
  "wifiPassword",
] as const;

/// The church wifi, applied and merged as a unit.
///
/// A name with no password draws an open-network QR (see wifiPayload), so a
/// sheet built from one laptop's name and another's password is a sheet that
/// cannot join. Wherever the per-key rules below would split the pair, the pair
/// follows whichever side owns `wifiSsid`.
///
/// And the pair is only an opinion when `wifiSsid` is present. Settings writes
/// "" for a name the operator cleared, so a present-but-empty name means
/// "this organization has no wifi on its sheet" and propagates; an ABSENT name means
/// nobody has ever set or synced it here, and says nothing. That is what keeps
/// a laptop that never typed the wifi — or a church row written before the
/// wifi synced at all — from erasing it on the machines that have it.
const WIFI_PAIR = ["wifiSsid", "wifiPassword"] as const;
const isWifiKey = (key: string): boolean => (WIFI_PAIR as readonly string[]).includes(key);

/// The output volume, written as a pair: the dB fader position and the same
/// level as the old linear gain, for consoles on an older build. A merge that
/// took one from this browser and the other from the row would leave the two
/// builds playing different levels, so they move together like the wifi.
const VOLUME_PAIR = ["outputFader", "defaultVolume"] as const;
const isVolumeKey = (key: string): boolean => (VOLUME_PAIR as readonly string[]).includes(key);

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
  // A stray password with no name is not a wifi this browser holds an opinion
  // about (see WIFI_PAIR) and must not travel on its own.
  if (config["wifiSsid"] === undefined) delete config["wifiPassword"];
  return config;
}

/// What the church's row says, in the shape snapshotConfig would give after
/// applyConfig wrote it — the setup this browser can call confirmed. Differs
/// from a snapshot taken after applying only where applyConfig KEPT a local
/// value (a wifi the row has never carried), which is exactly the part that
/// still needs to go up.
export function confirmedConfig(config: unknown): ConsoleConfig {
  const record = typeof config === "object" && config !== null ? (config as Record<string, unknown>) : {};
  const confirmed: ConsoleConfig = {};
  for (const key of SYNCED_KEYS) {
    const value = record[key];
    if (typeof value === "string") confirmed[key] = value;
  }
  if (confirmed["wifiSsid"] === undefined) delete confirmed["wifiPassword"];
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
  for (const key of SYNCED_KEYS) {
    if (isWifiKey(key)) continue;
    const value = record[key];
    if (typeof value === "string") storage.setItem(key, value);
    else storage.removeItem(key);
  }
  // The wifi only when the row has an opinion about it, and then both fields,
  // so this browser never holds the row's name with its own old password.
  if (typeof record["wifiSsid"] === "string") {
    storage.setItem("wifiSsid", record["wifiSsid"]);
    const password = record["wifiPassword"];
    if (typeof password === "string") storage.setItem("wifiPassword", password);
    else storage.removeItem("wifiPassword");
  }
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
/// The wifi fields come as a pair: an edit to either makes both pending, so a
/// merge re-applies this browser's whole wifi rather than its password over
/// another laptop's network name.
export function changedKeys(before: ConsoleConfig, after: ConsoleConfig): string[] {
  const changed: string[] = SYNCED_KEYS.filter((key) => before[key] !== after[key]);
  if (changed.some(isWifiKey)) {
    for (const key of WIFI_PAIR) if (!changed.includes(key)) changed.push(key);
  }
  if (changed.some(isVolumeKey)) {
    for (const key of VOLUME_PAIR) if (!changed.includes(key)) changed.push(key);
  }
  return changed;
}
