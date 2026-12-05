/// An in-memory stand-in for the Upstash Redis REST store, for a self-hosted
/// server that runs as ONE process (a laptop at the sound desk, one Docker
/// container).
///
/// Why an emulator instead of a code path: `api/signal.ts` is load-bearing and
/// deliberately self-contained (CLAUDE.md, "Load-bearing limits"). Teaching it
/// a second store would fork the code that every congregation depends on. So
/// the functions stay exactly as Vercel runs them, and this answers the same
/// HTTP calls they already make: `POST <url>` with a JSON command array,
/// `{ result }` back. `installMemoryStore` points UPSTASH_REDIS_REST_URL at a
/// reserved `.invalid` address and answers it inside `fetch`, so nothing
/// listens on a port and nothing outside the process can reach the store.
///
/// Only the commands `api/` sends are implemented, with Redis's own replies.
/// An unknown command (or an EVAL script this does not know) is an error, the
/// same as Upstash refusing it, so a later change to `api/` fails its tests
/// here rather than silently doing something else.
///
/// The data is gone when the process stops. That is fine for what it holds:
/// rooms live for minutes, offers for seconds, counters for a day.

type Value = { kind: "string"; value: string } | { kind: "list"; value: string[] };

interface Entry {
  data: Value;
  /// Epoch ms, or null for no expiry.
  expiresAt: number | null;
}

class StoreError extends Error {}

/// The three scripts api/signal.ts sends, matched by their exact text. A
/// changed script is a new script, and this refuses it until it is taught it.
const REMEMBER_SCRIPT =
  "local was = redis.call('GET', KEYS[1]) if was == false or was == ARGV[1] then return redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]) end return nil";
const RESTAMP_SCRIPT =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL') end return nil";
const DROP_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

/// The most keys held at once. Real use is a few keys per room and per phone
/// joining.
export const MAX_KEYS = 50_000;
/// The most bytes of keys and values held at once (STORE_MAX_MB overrides).
/// Offers are the big values (an SDP can be tens of kilobytes) and anyone who
/// can reach the server can send them to made-up room codes, so this is what
/// stops a flood from running a laptop out of memory mid-service.
export const MAX_BYTES = 64 * 1024 * 1024;

function sizeOf(key: string, data: Value): number {
  return key.length + (data.kind === "string" ? data.value.length : data.value.reduce((n, v) => n + v.length, 0));
}

export class MemoryStore {
  /// In least-recently-used order: every read or write moves a key to the end.
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxKeys: number = MAX_KEYS,
    private readonly maxBytes: number = MAX_BYTES,
  ) {}

  /// Bytes currently held, for tests.
  get heldBytes(): number {
    return this.bytes;
  }

  /// Every write goes through here, so the byte count stays true. Past either
  /// limit the LEAST RECENTLY USED keys are dropped, like Redis's
  /// allkeys-lru, rather than the write refused. Refusing let one stranger
  /// fill the store with offers to made-up rooms (or 13-hour room memories)
  /// and lock every real phone and console out (found in review). What a live
  /// service uses is touched every second (its claim, a phone's fresh offer),
  /// so a flood only ever pushes out other flood, and an evicted key is
  /// either one nobody was going to read or a rate count that starts again.
  private put(key: string, entry: Entry): void {
    const size = sizeOf(key, entry.data);
    if (size > this.maxBytes) throw new StoreError("OOM value larger than the store");
    this.drop(key);
    this.entries.set(key, entry);
    this.bytes += size;
    for (const oldest of this.entries.keys()) {
      if (this.bytes <= this.maxBytes && this.entries.size <= this.maxKeys) break;
      if (oldest === key) continue;
      this.drop(oldest);
    }
  }

  private drop(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    this.bytes -= sizeOf(key, entry.data);
    return true;
  }

  /// Keys currently held, for tests and the periodic sweep.
  get size(): number {
    this.sweep();
    return this.entries.size;
  }

  /// Drops expired keys. Reads already ignore them; this only frees memory.
  sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) this.drop(key);
    }
  }

  private live(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      this.drop(key);
      return undefined;
    }
    // Used: to the back of the eviction queue.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  private string(key: string): string | null {
    const entry = this.live(key);
    if (!entry) return null;
    if (entry.data.kind !== "string") throw new StoreError("WRONGTYPE");
    return entry.data.value;
  }

  private list(key: string): string[] | null {
    const entry = this.live(key);
    if (!entry) return null;
    if (entry.data.kind !== "list") throw new StoreError("WRONGTYPE");
    return entry.data.value;
  }

  private seconds(value: unknown): number {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) throw new StoreError("invalid expire time");
    return n;
  }

  private integer(value: unknown): number {
    const n = Number(value);
    if (!Number.isInteger(n)) throw new StoreError("value is not an integer");
    return n;
  }

  private incrBy(key: string, by: number): number {
    const entry = this.live(key);
    const current = entry ? this.string(key) : "0";
    const n = Number(current);
    if (!Number.isInteger(n)) throw new StoreError("value is not an integer");
    const next = n + by;
    this.put(key, { data: { kind: "string", value: String(next) }, expiresAt: entry?.expiresAt ?? null });
    return next;
  }

  private set(args: string[]): "OK" | null {
    const [key, value, ...options] = args;
    if (key === undefined || value === undefined) throw new StoreError("wrong number of arguments");
    let nx = false;
    let keepTtl = false;
    let expiresAt: number | null = null;
    for (let i = 0; i < options.length; i++) {
      const option = options[i]!.toUpperCase();
      if (option === "NX") nx = true;
      else if (option === "KEEPTTL") keepTtl = true;
      else if (option === "EX") expiresAt = this.now() + this.seconds(options[++i]) * 1000;
      else throw new StoreError(`unsupported SET option ${option}`);
    }
    const existing = this.live(key);
    if (nx && existing) return null;
    this.put(key, {
      data: { kind: "string", value },
      expiresAt: keepTtl ? (existing?.expiresAt ?? null) : expiresAt,
    });
    return "OK";
  }

  private eval(args: string[]): unknown {
    const [script, numKeys, ...rest] = args;
    if (numKeys !== "1") throw new StoreError("only one key is supported");
    const [key, ...argv] = rest;
    if (key === undefined) throw new StoreError("wrong number of arguments");
    const current = this.string(key);
    if (script === REMEMBER_SCRIPT) {
      if (current === null || current === argv[0]) return this.set([key, argv[0]!, "EX", argv[1]!]);
      return null;
    }
    if (script === RESTAMP_SCRIPT) {
      if (current !== null && current === argv[0]) return this.set([key, argv[1]!, "KEEPTTL"]);
      return null;
    }
    if (script === DROP_SCRIPT) {
      if (current !== null && current === argv[0]) return this.drop(key) ? 1 : 0;
      return 0;
    }
    throw new StoreError("unknown script");
  }

  /// One command, as Upstash's REST API takes it: `["SET", "k", "v", "EX", 60]`.
  run(command: unknown): unknown {
    if (!Array.isArray(command) || command.length === 0) throw new StoreError("bad command");
    const [name, ...raw] = command as unknown[];
    const args = raw.map((a) => String(a));
    const key = args[0] ?? "";
    switch (String(name).toUpperCase()) {
      case "GET":
        return this.string(key);
      case "SET":
        return this.set(args);
      case "GETEX": {
        const value = this.string(key);
        if (value === null) return null;
        if (args[1]?.toUpperCase() === "EX") this.entries.get(key)!.expiresAt = this.now() + this.seconds(args[2]) * 1000;
        return value;
      }
      case "DEL":
        return args.reduce((n, k) => n + (this.live(k) && this.drop(k) ? 1 : 0), 0);
      case "EXISTS":
        return args.reduce((n, k) => n + (this.live(k) ? 1 : 0), 0);
      case "EXPIRE": {
        const entry = this.live(key);
        if (!entry) return 0;
        entry.expiresAt = this.now() + this.seconds(args[1]) * 1000;
        return 1;
      }
      case "INCR":
        return this.incrBy(key, 1);
      case "DECR":
        return this.incrBy(key, -1);
      case "RPUSH": {
        if (args.length < 2) throw new StoreError("wrong number of arguments");
        const list = this.list(key);
        const value = [...(list ?? []), ...args.slice(1)];
        this.put(key, { data: { kind: "list", value }, expiresAt: list ? this.entries.get(key)!.expiresAt : null });
        return value.length;
      }
      case "LPOP": {
        const list = this.list(key);
        const count = args[1] === undefined ? null : this.integer(args[1]);
        if (!list) return null;
        const taken = list.slice(0, count ?? 1);
        const rest = list.slice(taken.length);
        if (rest.length === 0) this.drop(key);
        else this.put(key, { data: { kind: "list", value: rest }, expiresAt: this.entries.get(key)!.expiresAt });
        return count === null ? (taken[0] ?? null) : taken;
      }
      case "LTRIM": {
        const list = this.list(key);
        if (!list) return "OK";
        const len = list.length;
        let start = this.integer(args[1]);
        let stop = this.integer(args[2]);
        if (start < 0) start = Math.max(0, len + start);
        if (stop < 0) stop = len + stop;
        const kept = start > stop || start >= len ? [] : list.slice(start, Math.min(stop, len - 1) + 1);
        if (kept.length === 0) this.drop(key);
        else this.put(key, { data: { kind: "list", value: kept }, expiresAt: this.entries.get(key)!.expiresAt });
        return "OK";
      }
      case "EVAL":
        return this.eval(args);
      default:
        throw new StoreError(`unsupported command ${String(name)}`);
    }
  }

  /// The Upstash REST answer for one command: `{ result }` or `{ error }`.
  respond(command: unknown): Response {
    try {
      return Response.json({ result: this.run(command) ?? null });
    } catch (e) {
      const message = e instanceof StoreError ? e.message : "store error";
      return Response.json({ error: message }, { status: 400 });
    }
  }
}

/// Reserved by RFC 2606: it can never resolve, so if this interception were
/// ever missing the call fails instead of reaching someone else's server.
export const MEMORY_STORE_URL = "https://every-tongue-memory-store.invalid/";

/// Routes the store's REST calls to `store`, and points the env vars `api/`
/// reads at it. Leaves any other fetch alone. Returns a function that undoes it.
export function installMemoryStore(store: MemoryStore, env: NodeJS.ProcessEnv = process.env): () => void {
  const token = crypto.randomUUID();
  env.UPSTASH_REDIS_REST_URL = MEMORY_STORE_URL;
  env.UPSTASH_REDIS_REST_TOKEN = token;
  const original = globalThis.fetch;
  const intercepted: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== MEMORY_STORE_URL) return original(input, init);
    if (new Headers(init?.headers).get("Authorization") !== `Bearer ${token}`) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    let command: unknown;
    try {
      command = JSON.parse(String(init?.body ?? ""));
    } catch {
      return Response.json({ error: "bad command" }, { status: 400 });
    }
    return store.respond(command);
  };
  globalThis.fetch = intercepted;
  const sweeper = setInterval(() => store.sweep(), 60_000);
  sweeper.unref?.();
  return () => {
    clearInterval(sweeper);
    if (globalThis.fetch === intercepted) globalThis.fetch = original;
  };
}
