import { beforeEach, describe, expect, it } from "vitest";
import { KeySync, type KeySyncTransport } from "./keySync";
import { NamedKeyStore, Settings, type KeyValueStorage } from "./settings";

class Memory implements KeyValueStorage {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

class FakeRow implements KeySyncTransport {
  sealed: string | null = null;
  reachable = true;
  pushes = 0;
  pulls = 0;
  async pullSealedKeys(): Promise<string | null | undefined> {
    this.pulls++;
    return this.reachable ? this.sealed : undefined;
  }
  async pushSealedKeys(sealed: string): Promise<boolean> {
    if (!this.reachable) return false;
    this.sealed = sealed;
    this.pushes++;
    return true;
  }
  async clearSealedKeys(): Promise<boolean> {
    if (!this.reachable) return false;
    this.sealed = null;
    return true;
  }
}

const PASS = "seven candles in the vestry";
const store = (s: Memory) => new NamedKeyStore(s, "keys", "sel", "legacy");

let storage: Memory;
let keys: NamedKeyStore;
let row: FakeRow;
let sync: KeySync;

beforeEach(() => {
  storage = new Memory();
  keys = store(storage);
  row = new FakeRow();
  sync = new KeySync(keys, row);
});

describe("KeySync", () => {
  it("carries a church's keys to a second machine", async () => {
    keys.selectedId = keys.add("Main", "AIza-main").id;
    keys.add("Youth", "AIza-youth");
    await expect(sync.enable(PASS)).resolves.toEqual({ ok: true });

    // A different laptop: same church row, empty browser.
    const other = new Memory();
    const otherKeys = store(other);
    const otherSync = new KeySync(otherKeys, row);
    await otherSync.refresh();
    expect(otherSync.status).toBe("locked");
    await expect(otherSync.unlock(PASS)).resolves.toEqual({ ok: true });
    expect(otherKeys.list().map((k) => k.name)).toEqual(["Main", "Youth"]);
    // The SELECTION travels too: restoring two keys without it would leave the
    // next service billing whichever account happened to sort first.
    expect(otherKeys.active()).toBe("AIza-main");
  });

  it("does not touch local keys when the passphrase is wrong", async () => {
    keys.selectedId = keys.add("Main", "AIza-main").id;
    await sync.enable(PASS);

    const other = new Memory();
    const otherKeys = store(other);
    otherKeys.selectedId = otherKeys.add("Local", "AIza-local").id;
    const otherSync = new KeySync(otherKeys, row);
    await expect(otherSync.unlock("wrong passphrase entirely")).resolves.toMatchObject({
      ok: false,
    });
    expect(otherKeys.active()).toBe("AIza-local");
    expect(otherSync.status).not.toBe("unlocked");
  });

  it("refuses to back up an empty picker", async () => {
    // Otherwise a church that enables this before pasting a key stores an empty
    // list and later restores nothing over a laptop that had keys.
    await expect(sync.enable(PASS)).resolves.toMatchObject({ ok: false });
    expect(row.sealed).toBeNull();
  });

  it("refuses a short passphrase before encrypting anything", async () => {
    keys.add("Main", "AIza-main");
    await expect(sync.enable("short")).resolves.toMatchObject({ ok: false });
    expect(row.sealed).toBeNull();
  });

  it("keeps the backup current as keys change, without asking again", async () => {
    keys.selectedId = keys.add("Main", "AIza-main").id;
    await sync.enable(PASS);
    keys.add("Second", "AIza-second");
    await sync.resync();

    const other = new Memory();
    const otherKeys = store(other);
    await new KeySync(otherKeys, row).unlock(PASS);
    expect(otherKeys.list()).toHaveLength(2);
  });

  it("stays quiet when it is not unlocked, and when the picker is empty", async () => {
    await sync.resync();
    expect(row.pushes).toBe(0);
    keys.selectedId = keys.add("Main", "AIza-main").id;
    await sync.enable(PASS);
    const after = row.pushes;
    keys.remove(keys.selectedId!);
    await sync.resync();
    // An emptied picker is not an instruction to erase the church's backup.
    expect(row.pushes).toBe(after);
  });

  it("reports a failed enable instead of claiming the keys are safe", async () => {
    keys.add("Main", "AIza-main");
    row.reachable = false;
    await expect(sync.enable(PASS)).resolves.toMatchObject({ ok: false });
    expect(sync.status).toBe("off");
  });

  it("stops holding the keys, and leaves this browser's alone", async () => {
    keys.selectedId = keys.add("Main", "AIza-main").id;
    await sync.enable(PASS);
    await expect(sync.disable()).resolves.toEqual({ ok: true });
    expect(row.sealed).toBeNull();
    expect(sync.status).toBe("off");
    expect(keys.active()).toBe("AIza-main");
  });

  it("keeps an unlocked session unlocked across a refresh", async () => {
    keys.add("Main", "AIza-main");
    await sync.enable(PASS);
    await sync.refresh();
    // Downgrading to locked here would drop the passphrase, and every key added
    // later in the morning would quietly stop being backed up.
    expect(sync.status).toBe("unlocked");
  });
});

/// Two laptops, one church row. Each of these is a thing the OTHER laptop did
/// after this one unlocked, and the rule under test is the same every time: the
/// row is the church's, so this browser follows it rather than overwriting it.
describe("KeySync against another laptop", () => {
  const unlockedHere = async () => {
    keys.selectedId = keys.add("Main", "AIza-main").id;
    await sync.enable(PASS);
    expect(sync.status).toBe("unlocked");
  };

  it("stands down when the other laptop switched the backup off", async () => {
    await unlockedHere();
    row.sealed = null; // "Stop storing" on the other machine
    keys.add("Youth", "AIza-youth"); // an edit here, which used to re-create the row
    await sync.resync();

    expect(sync.status).toBe("off");
    expect(row.sealed).toBeNull();
  });

  it("locks itself out when the other laptop re-sealed under a new passphrase", async () => {
    await unlockedHere();
    // The other laptop: unlock, then disable and re-enable under a new phrase.
    const otherKeys = store(new Memory());
    otherKeys.selectedId = otherKeys.add("Main", "AIza-main").id;
    const other = new KeySync(otherKeys, row);
    await other.enable("a different phrase entirely");
    const theirs = row.sealed;

    keys.add("Youth", "AIza-youth");
    await sync.resync();

    expect(sync.status).toBe("locked");
    // Their blob is untouched — writing ours back would have locked THEM out.
    expect(row.sealed).toBe(theirs);
  });

  it("takes the other laptop's key list on refresh while unlocked", async () => {
    await unlockedHere();
    const otherKeys = store(new Memory());
    const other = new KeySync(otherKeys, row);
    await other.unlock(PASS);
    otherKeys.remove(otherKeys.list()[0]!.id); // a leaked key, pulled everywhere
    otherKeys.selectedId = otherKeys.add("Fresh", "AIza-fresh").id;
    await other.resync();

    await sync.refresh();

    expect(sync.status).toBe("unlocked");
    expect(keys.list().map((k) => k.key)).toEqual(["AIza-fresh"]);
  });

  /// The other laptop removed a key, but THIS one is on air on a key the other
  /// had not selected. The list follows the row; the selection stays here —
  /// the engine re-reads it at every reconnect, and an hourly token refresh
  /// must not move a live service onto another account.
  it("takes the other laptop's list but keeps this desk's selection", async () => {
    keys.selectedId = keys.add("Main", "AIza-main").id;
    const youth = keys.add("Youth", "AIza-youth");
    keys.selectedId = youth.id; // on air on Youth
    await sync.enable(PASS);

    const otherKeys = store(new Memory());
    const other = new KeySync(otherKeys, row);
    await other.unlock(PASS);
    otherKeys.selectedId = otherKeys.list()[0]!.id; // the office prefers Main
    otherKeys.add("Guest", "AIza-guest");
    await other.resync();

    await sync.refresh();

    expect(keys.list().map((k) => k.name)).toEqual(["Main", "Youth", "Guest"]);
    expect(keys.selectedId).toBe(youth.id);
  });

  /// Our own last write needs no proof. Opening it costs a 600k-round
  /// derivation and, before this, ran on every hourly token refresh.
  it("does not decrypt a blob it wrote itself", async () => {
    keys.selectedId = keys.add("Main", "AIza-main").id;
    await sync.enable(PASS);
    const before = performance.now();
    await sync.refresh();
    await sync.refresh();
    // Two refreshes on a known blob: two pulls, no key derivation. A derivation
    // is hundreds of milliseconds even in a test; two of them would be obvious.
    expect(performance.now() - before).toBeLessThan(150);
    expect(sync.status).toBe("unlocked");
  });

  /// A refresh that lands while a resync is between reading and writing must
  /// not restore the old blob over the key the operator just added.
  it("does not restore an old blob over a resync in flight", async () => {
    keys.selectedId = keys.add("Main", "AIza-main").id;
    await sync.enable(PASS);
    keys.add("Youth", "AIza-youth");
    const resync = sync.resync(); // pulls, opens, seals — several awaits
    await sync.refresh(); // arrives in the middle
    await resync;
    expect(keys.list().map((k) => k.name)).toEqual(["Main", "Youth"]);
  });

  it("changes nothing when the row cannot be read", async () => {
    await unlockedHere();
    const before = row.sealed;
    row.reachable = false;

    await sync.refresh();
    keys.add("Youth", "AIza-youth");
    await sync.resync();

    // Still unlocked, still the passphrase, and the row exactly as it was: a
    // flaky connection must not be mistaken for "no backup" and sealed over.
    expect(sync.status).toBe("unlocked");
    expect(row.sealed).toBe(before);
    row.reachable = true;
    await sync.resync();
    expect(row.pushes).toBe(2);
  });

  it("says so when an unlock cannot reach the row", async () => {
    row.reachable = false;
    const result = await sync.unlock(PASS);
    expect(result).toEqual({ ok: false, message: expect.stringContaining("Could not reach") });
    expect(sync.status).toBe("off");
  });
});

/// The church wifi rides in the same sealed blob as the keys — never in the
/// readable console_config row — and always as a name-and-password pair.
describe("KeySync wifi", () => {
  const laptop = () => {
    const settings = new Settings(new Memory());
    const sync = new KeySync(settings.geminiKeys, row, () => {}, settings);
    return { settings, sync };
  };

  it("brings the church wifi to a second machine with the keys", async () => {
    const office = laptop();
    office.settings.geminiKeys.selectedId = office.settings.geminiKeys.add("Main", "AIza-main").id;
    office.settings.wifiSsid = "Church Guest";
    office.settings.wifiPassword = "psalm 23 ";
    await office.sync.enable(PASS);
    expect(row.sealed).not.toContain("psalm 23");

    const desk = laptop();
    expect(desk.settings.wifiSsid).toBeNull();
    await expect(desk.sync.unlock(PASS)).resolves.toEqual({ ok: true });
    expect(desk.settings.wifiSsid).toBe("Church Guest");
    expect(desk.settings.wifiPassword).toBe("psalm 23 ");
  });

  it("keeps the wifi current as it changes, and follows another laptop's edit", async () => {
    const office = laptop();
    office.settings.geminiKeys.add("Main", "AIza-main");
    office.settings.wifiSsid = "Old Net";
    office.settings.wifiPassword = "old-pass";
    await office.sync.enable(PASS);

    const desk = laptop();
    await desk.sync.unlock(PASS);
    expect(desk.settings.wifiSsid).toBe("Old Net");

    office.settings.wifiSsid = "New Net";
    office.settings.wifiPassword = "new-pass";
    await office.sync.resync();
    await desk.sync.refresh();
    expect(desk.settings.wifiSsid).toBe("New Net");
    expect(desk.settings.wifiPassword).toBe("new-pass");
  });

  it("clears both fields when the church removed its wifi", async () => {
    const office = laptop();
    office.settings.geminiKeys.add("Main", "AIza-main");
    await office.sync.enable(PASS); // no wifi set

    const desk = laptop();
    desk.settings.wifiSsid = "Stale Net";
    desk.settings.wifiPassword = "stale";
    await desk.sync.unlock(PASS);
    // Not a stale password left behind under no name, nor the stale name with
    // nothing: the pair goes together.
    expect(desk.settings.wifiSsid).toBeNull();
    expect(desk.settings.wifiPassword).toBe("");
  });

  it("leaves this machine's wifi alone when the backup predates wifi", async () => {
    // A blob sealed by a console without wifi support, i.e. no wifi field.
    keys.selectedId = keys.add("Main", "AIza-main").id;
    await sync.enable(PASS);

    const desk = laptop();
    desk.settings.wifiSsid = "Church Guest";
    desk.settings.wifiPassword = "pw";
    await desk.sync.unlock(PASS);
    expect(desk.settings.wifiSsid).toBe("Church Guest");
    expect(desk.settings.wifiPassword).toBe("pw");
  });
});
