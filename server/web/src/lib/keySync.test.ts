import { beforeEach, describe, expect, it } from "vitest";
import { KeySync, type KeySyncTransport } from "./keySync";
import { NamedKeyStore, type KeyValueStorage } from "./settings";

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
  async pullSealedKeys(): Promise<string | null> {
    return this.reachable ? this.sealed : null;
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
