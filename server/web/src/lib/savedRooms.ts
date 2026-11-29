/// Previously joined room codes, remembered in localStorage so a regular
/// congregant can rejoin on Sunday in one tap without retyping.
///
/// Storage failures (Safari private mode, quota, disabled storage, corrupt
/// JSON) are silent no-ops: losing the shortcut list must never prevent
/// joining a service.

import { normalizeRoomCode } from "./signaling";

export const SAVED_ROOMS_KEY = "clt.savedRooms";
export const MAX_SAVED_ROOMS = 5;

export interface SavedRoom {
  code: string;
  lang?: string;
  lastUsedAt: number;
}

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  return storage === undefined ? defaultStorage() : storage;
}

function normalizeLang(lang: unknown): string | undefined {
  if (typeof lang !== "string") return undefined;
  const trimmed = lang.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseEntry(raw: unknown): SavedRoom | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record["code"] !== "string") return null;
  const code = normalizeRoomCode(record["code"]);
  if (!code) return null;
  const lang = normalizeLang(record["lang"]);
  const lastUsedAt =
    typeof record["lastUsedAt"] === "number" && Number.isFinite(record["lastUsedAt"])
      ? record["lastUsedAt"]
      : 0;
  return lang ? { code, lang, lastUsedAt } : { code, lastUsedAt };
}

function writeRooms(rooms: SavedRoom[], storage: StorageLike | null): void {
  if (!storage) return;
  try {
    if (rooms.length === 0) {
      storage.removeItem(SAVED_ROOMS_KEY);
    } else {
      storage.setItem(SAVED_ROOMS_KEY, JSON.stringify(rooms));
    }
  } catch {
    // Private browsing or quota exceeded — this visit still works.
  }
}

/// Read saved rooms in MRU order, deduplicated and capped at MAX_SAVED_ROOMS.
export function loadSavedRooms(storage?: StorageLike | null): SavedRoom[] {
  const store = resolveStorage(storage);
  if (!store) return [];
  let raw: string | null;
  try {
    raw = store.getItem(SAVED_ROOMS_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const valid = parsed.flatMap((item) => {
    const entry = parseEntry(item);
    return entry ? [entry] : [];
  });
  valid.sort((a, b) => b.lastUsedAt - a.lastUsedAt);

  const seen = new Set<string>();
  const deduped: SavedRoom[] = [];
  for (const entry of valid) {
    if (seen.has(entry.code)) continue;
    seen.add(entry.code);
    deduped.push(entry);
    if (deduped.length >= MAX_SAVED_ROOMS) break;
  }
  return deduped;
}

/// Record a room as most recently used, updating its language when provided
/// (or preserving the previously saved language if omitted). Returns the new list.
export function saveRoom(
  code: string,
  lang?: string,
  storage?: StorageLike | null,
  now: () => number = () => Date.now(),
): SavedRoom[] {
  const store = resolveStorage(storage);
  const existing = loadSavedRooms(store);
  const normalized = normalizeRoomCode(code);
  if (!normalized) return existing;

  const previous = existing.find((entry) => entry.code === normalized);
  const nextLang = normalizeLang(lang) ?? previous?.lang;
  const updated: SavedRoom = nextLang
    ? { code: normalized, lang: nextLang, lastUsedAt: now() }
    : { code: normalized, lastUsedAt: now() };

  const next = [updated, ...existing.filter((entry) => entry.code !== normalized)].slice(
    0,
    MAX_SAVED_ROOMS,
  );
  writeRooms(next, store);
  return next;
}

/// Forget a saved room code. Returns the remaining list.
export function removeSavedRoom(code: string, storage?: StorageLike | null): SavedRoom[] {
  const store = resolveStorage(storage);
  const existing = loadSavedRooms(store);
  const normalized = normalizeRoomCode(code);
  if (!normalized) return existing;

  const next = existing.filter((entry) => entry.code !== normalized);
  if (next.length !== existing.length) {
    writeRooms(next, store);
  }
  return next;
}
