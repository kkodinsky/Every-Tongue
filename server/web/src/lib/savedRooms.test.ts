import { describe, expect, it } from "vitest";
import {
  loadSavedRooms,
  MAX_SAVED_ROOMS,
  removeSavedRoom,
  SAVED_ROOMS_KEY,
  saveRoom,
  type StorageLike,
} from "./savedRooms";

function memoryStorage(initial: Record<string, string> = {}): StorageLike & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function throwingStorage(): StorageLike {
  return {
    getItem: () => {
      throw new Error("storage blocked");
    },
    setItem: () => {
      throw new Error("quota exceeded");
    },
    removeItem: () => {
      throw new Error("storage blocked");
    },
  };
}

// Valid codes drawn from signaling.ts's CODE_ALPHABET (no I/1/O/0/S/5/Z/2/U/V).
const CODES = ["A3B4C6", "D7E8F9", "G3H4J6", "K7L8M9", "N3P4Q6", "R7T8W9"];

describe("savedRooms", () => {
  it("returns an empty list when nothing is stored", () => {
    const store = memoryStorage();
    expect(loadSavedRooms(store)).toEqual([]);
  });

  it("normalizes codes to uppercase and persists lang and timestamp", () => {
    const store = memoryStorage();
    const saved = saveRoom(" a3b-4c6 ", "et", store, () => 1000);
    expect(saved).toEqual([{ code: "A3B4C6", lang: "et", lastUsedAt: 1000 }]);
    expect(loadSavedRooms(store)).toEqual([{ code: "A3B4C6", lang: "et", lastUsedAt: 1000 }]);
  });

  it("ignores invalid room codes without mutating storage", () => {
    const store = memoryStorage();
    expect(saveRoom("TOO-LONG-CODE", "en", store, () => 1000)).toEqual([]);
    expect(saveRoom("O0I1S5", "en", store, () => 1000)).toEqual([]);
    expect(store.data.has(SAVED_ROOMS_KEY)).toBe(false);
  });

  it("deduplicates and promotes re-saved rooms to the front (MRU)", () => {
    const store = memoryStorage();
    saveRoom(CODES[0]!, "en", store, () => 100);
    saveRoom(CODES[1]!, "ru", store, () => 200);
    const updated = saveRoom(CODES[0]!.toLowerCase(), "et", store, () => 300);

    expect(updated).toEqual([
      { code: CODES[0]!, lang: "et", lastUsedAt: 300 },
      { code: CODES[1]!, lang: "ru", lastUsedAt: 200 },
    ]);
    expect(loadSavedRooms(store)).toEqual(updated);
  });

  it("preserves previously saved language when re-saved without one", () => {
    const store = memoryStorage();
    saveRoom(CODES[0]!, "uk", store, () => 100);
    const updated = saveRoom(CODES[0]!, undefined, store, () => 200);
    expect(updated).toEqual([{ code: CODES[0]!, lang: "uk", lastUsedAt: 200 }]);
  });

  it("caps stored entries at MAX_SAVED_ROOMS, evicting the oldest", () => {
    const store = memoryStorage();
    CODES.forEach((code, i) => {
      saveRoom(code, "en", store, () => (i + 1) * 100);
    });
    const rooms = loadSavedRooms(store);
    expect(rooms).toHaveLength(MAX_SAVED_ROOMS);
    expect(rooms.map((r) => r.code)).toEqual(CODES.slice(1).reverse());
  });

  it("removes a saved room and clears the key when empty", () => {
    const store = memoryStorage();
    saveRoom(CODES[0]!, "en", store, () => 100);
    saveRoom(CODES[1]!, "ru", store, () => 200);

    const afterFirst = removeSavedRoom(CODES[0]!.toLowerCase(), store);
    expect(afterFirst).toEqual([{ code: CODES[1]!, lang: "ru", lastUsedAt: 200 }]);

    const afterSecond = removeSavedRoom(CODES[1]!, store);
    expect(afterSecond).toEqual([]);
    expect(store.data.has(SAVED_ROOMS_KEY)).toBe(false);
  });

  it("handles corrupt JSON, non-array payloads, and malformed items gracefully", () => {
    expect(loadSavedRooms(memoryStorage({ [SAVED_ROOMS_KEY]: "{not-json" }))).toEqual([]);
    expect(loadSavedRooms(memoryStorage({ [SAVED_ROOMS_KEY]: '{"code":"A3B4C6"}' }))).toEqual([]);

    const mixed = JSON.stringify([
      null,
      42,
      { code: "INVALID" },
      { code: "a3b4c6", lang: "  et ", lastUsedAt: 100 },
      { code: "A3B4C6", lang: "ru", lastUsedAt: 250 },
      { code: "D7E8F9", lang: "", lastUsedAt: "not-a-number" },
    ]);
    expect(loadSavedRooms(memoryStorage({ [SAVED_ROOMS_KEY]: mixed }))).toEqual([
      { code: "A3B4C6", lang: "ru", lastUsedAt: 250 },
      { code: "D7E8F9", lastUsedAt: 0 },
    ]);
  });

  it("no-ops cleanly when storage is unavailable or throws", () => {
    expect(loadSavedRooms(null)).toEqual([]);
    expect(saveRoom(CODES[0]!, "en", null, () => 100)).toEqual([
      { code: CODES[0]!, lang: "en", lastUsedAt: 100 },
    ]);
    expect(removeSavedRoom(CODES[0]!, null)).toEqual([]);

    const broken = throwingStorage();
    expect(loadSavedRooms(broken)).toEqual([]);
    expect(saveRoom(CODES[0]!, "en", broken, () => 100)).toEqual([
      { code: CODES[0]!, lang: "en", lastUsedAt: 100 },
    ]);
    expect(removeSavedRoom(CODES[0]!, broken)).toEqual([]);
  });
});
