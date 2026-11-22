// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Account, PAST_LINES_SHOWN } from "./account";

/// A Supabase stand-in with a small in-memory database, no network.
///
/// Hand-built rather than mocked wholesale because the behaviour under test is
/// how Account REACTS — to auth events, and to what another laptop wrote to the
/// church's row. So the fake keeps real rows, honours the `.eq("updated_at")`
/// condition the way Postgres would, and lets two Accounts share one database.
type Row = Record<string, unknown>;

class Db {
  tables = new Map<string, Row[]>();
  clock = 0;
  writes = 0;
  signals: AbortSignal[] = [];
  constructor() {
    this.tables.set("memberships", [
      { church_id: "c1", churches: { id: "c1", name: "Example Church" } },
    ]);
    this.tables.set("console_config", []);
    this.tables.set("console_keys", []);
  }
  rows(table: string): Row[] {
    return this.tables.get(table) ?? [];
  }
  stamp(): string {
    this.clock += 1;
    return `t${this.clock}`;
  }
}

type Op =
  | { kind: "select" }
  | { kind: "insert"; row: Row }
  | { kind: "update"; patch: Row }
  | { kind: "upsert"; row: Row }
  | { kind: "delete" };

/// Just enough of PostgrestBuilder: chainable, thenable, one table at a time.
class Query implements PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }> {
  private op: Op = { kind: "select" };
  private filters: [string, unknown][] = [];
  private single = false;
  constructor(
    private readonly db: Db,
    private readonly table: string,
  ) {}
  select(): this {
    return this;
  }
  order(): this {
    return this;
  }
  limit(): this {
    return this;
  }
  private window: [number, number] | null = null;
  range(from: number, to: number): this {
    this.window = [from, to];
    return this;
  }
  abortSignal(signal: AbortSignal): this {
    this.db.signals.push(signal);
    return this;
  }
  eq(column: string, value: unknown): this {
    this.filters.push([column, value]);
    return this;
  }
  insert(row: Row): this {
    this.op = { kind: "insert", row };
    return this;
  }
  update(patch: Row): this {
    this.op = { kind: "update", patch };
    return this;
  }
  upsert(row: Row): this {
    this.op = { kind: "upsert", row };
    return this;
  }
  delete(): this {
    this.op = { kind: "delete" };
    return this;
  }
  maybeSingle(): this {
    this.single = true;
    return this;
  }
  private matches(row: Row): boolean {
    return this.filters.every(([column, value]) => row[column] === value);
  }
  private run(): { data: unknown; error: { message: string; code?: string } | null } {
    const rows = this.db.rows(this.table);
    const op = this.op;
    let result: Row[];
    switch (op.kind) {
      case "select":
        result = rows.filter((r) => this.matches(r));
        break;
      case "insert": {
        this.db.writes += 1;
        if (rows.some((r) => r["church_id"] === op.row["church_id"])) {
          return { data: null, error: { message: "duplicate key", code: "23505" } };
        }
        const row = { ...op.row, updated_at: this.db.stamp() };
        rows.push(row);
        result = [row];
        break;
      }
      case "update":
        this.db.writes += 1;
        result = rows.filter((r) => this.matches(r));
        for (const row of result) Object.assign(row, op.patch, { updated_at: this.db.stamp() });
        break;
      case "upsert": {
        this.db.writes += 1;
        const existing = rows.find((r) => r["church_id"] === op.row["church_id"]);
        if (existing) Object.assign(existing, op.row, { updated_at: this.db.stamp() });
        else rows.push({ ...op.row, updated_at: this.db.stamp() });
        result = [];
        break;
      }
      case "delete": {
        this.db.writes += 1;
        const keep = rows.filter((r) => !this.matches(r));
        this.db.tables.set(this.table, keep);
        result = [];
        break;
      }
    }
    // Rows are handed out as copies, so a stale reference in one Account cannot
    // see another's write — the same as a real client that only ever has JSON.
    if (this.window) result = result.slice(this.window[0], this.window[1] + 1);
    const copies = result.map((r) => ({ ...r }));
    return { data: this.single ? (copies[0] ?? null) : copies, error: null };
  }
  then<R1 = unknown, R2 = never>(
    onfulfilled?: ((value: { data: unknown; error: { message: string; code?: string } | null }) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2> {
    return Promise.resolve(this.run()).then(onfulfilled, onrejected);
  }
}

type Listener = (event: string, session: unknown) => void;
const sessionFor = (email: string) => ({ access_token: "tok", user: { email } });

function fakeClient(db = new Db(), overrides: Record<string, unknown> = {}) {
  let listener: Listener | null = null;
  const calls: {
    resetFor?: string;
    resetOptions?: unknown;
    updated?: unknown;
    signOut?: unknown;
  } = {};

  const client = {
    auth: {
      getSession: async () => ({ data: { session: null } }),
      onAuthStateChange: (fn: Listener) => {
        listener = fn;
        return { data: { subscription: { unsubscribe() {} } } };
      },
      signInWithPassword: async () => ({ error: null }),
      resetPasswordForEmail: async (email: string, options: unknown) => {
        calls.resetFor = email;
        calls.resetOptions = options;
        return { error: null };
      },
      updateUser: async (attrs: unknown) => {
        calls.updated = attrs;
        return { error: null };
      },
      signOut: async (options: unknown) => {
        calls.signOut = options;
        return { error: null };
      },
      ...(overrides.auth as object | undefined),
    },
    from: (table: string) => new Query(db, table),
  };

  return {
    // Loosely typed on purpose: tests reach in and replace auth methods.
    client: client as unknown as { auth: Record<string, unknown>; from: (table: string) => unknown },
    calls,
    db,
    hasListener: () => listener !== null,
    fire(event: string, email: string | null) {
      listener?.(event, email === null ? null : sessionFor(email));
    },
  };
}

const storage = () => {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
};

/// Fake timers for the whole file, not per step: the account's debounce and
/// lookup timeout are real timers, and a test that flips between fake and real
/// clocks mid-flight strands whichever timer was armed under the other one.
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  location.hash = "";
});

/// The account's event handling is async inside a sync callback, so a tick has
/// to pass before its state is settled.
const settle = () => vi.advanceTimersByTimeAsync(1);

/// Run the debounce out and let the write land.
async function flushSync(account: Account): Promise<void> {
  account.scheduleSync();
  await vi.advanceTimersByTimeAsync(2100);
}

describe("password recovery", () => {
  /// THE ONE THAT MATTERS. A recovery link carries a real session, and
  /// onAuthStateChange used to ignore the event kind and adopt every session it
  /// saw — so clicking "reset my password" signed the operator into the console
  /// and never asked for a new password. The reset appeared to do nothing, and
  /// the link was spent.
  it("does not sign the operator in when they arrive on a recovery link", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();

    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();

    expect(account.state.kind).toBe("recovering");
  });

  /// The second way the same bug came back. The library fires PASSWORD_RECOVERY
  /// as soon as it has parsed the link — while getSession() is still being
  /// awaited — and the console used to subscribe only after that. The event went
  /// to nobody; the test above passed because its fake fired late.
  it("hears a recovery that fires before the session lookup returns", async () => {
    const fake = fakeClient();
    fake.client.auth["getSession"] = async () => {
      // The library's real ordering: the event goes out during initialisation.
      fake.fire("PASSWORD_RECOVERY", "operator@example.org");
      return { data: { session: sessionFor("operator@example.org") } };
    };
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    await settle();

    expect(account.state).toEqual({ kind: "recovering", email: "operator@example.org" });
  });

  /// And the third: no event at all, only an unlabelled session from a page whose
  /// URL says what it is. The console must not need the event to get this right.
  it("treats the session on a recovery URL as a recovery, event or not", async () => {
    location.hash = "#access_token=abc&type=recovery&refresh_token=def";
    const fake = fakeClient();
    fake.client.auth["getSession"] = async () => ({ data: { session: sessionFor("operator@example.org") } });
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    fake.fire("INITIAL_SESSION", "operator@example.org");
    await settle();

    expect(account.state).toEqual({ kind: "recovering", email: "operator@example.org" });
    expect(fake.db.writes).toBe(0);
  });

  it("carries the address through, so the form can say whose password this is", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();

    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();

    expect(account.state).toEqual({ kind: "recovering", email: "operator@example.org" });
  });

  /// An ordinary sign-in must still land in the console — the recovery branch
  /// must not swallow every session.
  it("still adopts an ordinary sign-in", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();

    fake.fire("SIGNED_IN", "operator@example.org");
    await settle();

    expect(account.state.kind).toBe("signed-in");
  });

  it("asks Supabase to send the reset, and points the link at this console", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();

    await account.sendPasswordReset("operator@example.org");

    expect(fake.calls.resetFor).toBe("operator@example.org");
    // The link has to come back to the console, not to the landing page.
    expect((fake.calls.resetOptions as { redirectTo?: string }).redirectTo).toContain("/console");
  });

  /// Never confirm or deny that an address has an account: this endpoint is
  /// reachable by anyone, and a different answer for a known address turns the
  /// form into a way to enumerate a church's operators.
  it("says the same thing whether or not the address has an account", async () => {
    const fake = fakeClient(new Db(), {
      auth: { resetPasswordForEmail: async () => ({ error: { message: "User not found" } }) },
    });
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();

    await account.sendPasswordReset("nobody@example.com");

    expect(account.state).toEqual({ kind: "reset-sent", email: "nobody@example.com" });
  });

  it("sets the new password and leaves the operator signed in", async () => {
    location.hash = "#access_token=abc&type=recovery";
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();

    await account.updatePassword("a-long-enough-passphrase");
    // The library reports the change back through the same listener.
    fake.fire("USER_UPDATED", "operator@example.org");
    await settle();

    expect(fake.calls.updated).toEqual({ password: "a-long-enough-passphrase" });
    expect(account.state.kind).toBe("signed-in");
  });

  /// updateUser fires USER_UPDATED into the listener before it returns. With
  /// the hold cleared early, that event adopted the session once and
  /// updatePassword adopted it again — two church lookups, two pulls, racing.
  it("adopts the session exactly once after the password is set", async () => {
    const fake = fakeClient();
    let lookups = 0;
    const from = fake.client.from;
    fake.client.from = (table: string) => {
      if (table === "memberships") lookups += 1;
      return from(table);
    };
    fake.client.auth["updateUser"] = async () => {
      fake.fire("USER_UPDATED", "operator@example.org"); // the library's real ordering
      return { error: null };
    };
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();

    await account.updatePassword("a-long-enough-passphrase");
    await settle();

    expect(account.state.kind).toBe("signed-in");
    expect(lookups).toBe(1);
  });

  it("reports a refused password instead of pretending it was set", async () => {
    const fake = fakeClient(new Db(), {
      auth: { updateUser: async () => ({ error: { message: "Password should be at least 6 characters" } }) },
    });
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();

    await account.updatePassword("short");

    expect(account.state).toEqual({
      kind: "error",
      message: "Password should be at least 6 characters",
    });
  });

  /// A recovery session is a real session, so the console would otherwise write
  /// the church's settings while the operator is mid-reset — and adopt() has not
  /// run, so there is no church to write them against.
  ///
  /// Asserts the WRITE did not happen, not merely that the state looks right: a
  /// version of this that only checked `state.kind` would pass even if the push
  /// went through.
  it("does not write the church's settings while a reset is in progress", async () => {
    const fake = fakeClient();
    const store = storage();
    store.setItem("inputFloorDb", "-45");
    const account = new Account({ storage: store, client: fake.client as never });
    await account.init();
    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();

    await flushSync(account);

    expect(fake.db.writes).toBe(0);
  });

  /// The mirror of the above: once the password is set and the operator is
  /// properly signed in, syncing must work again — a guard that never lifts
  /// would silently stop a church's settings from ever being saved.
  it("resumes writing settings once the reset completes", async () => {
    const fake = fakeClient();
    const store = storage();
    store.setItem("inputFloorDb", "-45");
    const account = new Account({ storage: store, client: fake.client as never });
    await account.init();
    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();
    await account.updatePassword("a-long-enough-passphrase");

    await flushSync(account);

    expect(fake.db.writes).toBe(1);
    expect(fake.db.rows("console_config")[0]?.["config"]).toEqual({ inputFloorDb: "-45" });
  });
});

describe("the door", () => {
  /// The gate hides everything but "Working…" while the account loads. If the
  /// church lookup never answers — a wifi that swallows a hostname has happened
  /// in this building — that must resolve to something an operator can act on
  /// rather than stand between them and the sound desk.
  it("gives up on a church lookup that never answers", async () => {
    const fake = fakeClient(new Db(), {
      auth: { getSession: async () => ({ data: { session: sessionFor("operator@example.org") } }) },
    });
    fake.client.from = (table: string) => {
      const query = new Query(fake.db, table);
      if (table === "memberships") query.then = () => new Promise(() => {});
      return query;
    };
    const account = new Account({ storage: storage(), client: fake.client as never });
    void account.init();
    await vi.advanceTimersByTimeAsync(8100);

    expect(account.state.kind).toBe("error");
    expect((account.state as { message: string }).message).toContain("Could not reach the account service");
  });

  /// The library refreshes the token about hourly and fires an event each
  /// time, which re-runs the lookup. One that fails mid-service used to drop
  /// the account to `error` — a state the door blocks on — and put the
  /// sign-in wall over a running console.
  it("stays signed in when a re-check on a token refresh cannot reach the service", async () => {
    const fake = fakeClient(new Db(), {
      auth: { getSession: async () => ({ data: { session: sessionFor("operator@example.org") } }) },
    });
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    expect(account.state.kind).toBe("signed-in");

    fake.client.from = (table: string) => {
      const query = new Query(fake.db, table);
      if (table === "memberships") query.then = () => new Promise(() => {});
      return query;
    };
    fake.fire("TOKEN_REFRESHED", "operator@example.org");
    await vi.advanceTimersByTimeAsync(8100);

    expect(account.state.kind).toBe("signed-in");
  });

  /// A refused password leaves the state at `error`; the door reads this to
  /// keep the new-password form up instead of the sign-in one.
  it("still owes a new password after one is refused", async () => {
    const fake = fakeClient(new Db(), {
      auth: { updateUser: async () => ({ error: { message: "Password should be at least 12 characters" } }) },
    });
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();
    await account.updatePassword("short");

    expect(account.state.kind).toBe("error");
    expect(account.recoveryPending).toBe(true);
  });

  /// Signing out here must not sign out the booth laptop across town.
  it("signs out this browser only", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();

    await account.signOut();

    expect(fake.calls.signOut).toEqual({ scope: "local" });
  });
});

describe("two laptops on one church", () => {
  /// The office laptop and the booth laptop are both signed in. Each changes a
  /// different setting. Before the write was conditional, whichever pushed
  /// second flattened the other's change with its own stale copy of the row —
  /// and the operator at the desk never learned their gate floor had moved.
  it("keeps both machines' changes instead of the last writer's copy", async () => {
    const db = new Db();
    const signedIn = (email: string) => ({
      auth: { getSession: async () => ({ data: { session: sessionFor(email) } }) },
    });
    const officeStore = storage();
    const boothStore = storage();
    const office = new Account({
      storage: officeStore,
      client: fakeClient(db, signedIn("a@church.org")).client as never,
    });
    const booth = new Account({
      storage: boothStore,
      client: fakeClient(db, signedIn("b@church.org")).client as never,
    });

    // The office seeds the row, and the booth signs in and receives it.
    officeStore.setItem("inputFloorDb", "-45");
    officeStore.setItem("captionLineCount", "6");
    await office.init();
    await flushSync(office);
    await booth.init();
    expect(boothStore.getItem("inputFloorDb")).toBe("-45");

    // Office moves the floor; booth, unaware, changes the caption count.
    officeStore.setItem("inputFloorDb", "-50");
    await flushSync(office);
    boothStore.setItem("captionLineCount", "8");
    await flushSync(booth);
    // The booth's first write lost the race; its merge write follows.
    await flushSync(booth);

    const row = db.rows("console_config")[0]?.["config"] as Record<string, string>;
    expect(row).toEqual({ inputFloorDb: "-50", captionLineCount: "8" });
    // And the booth now holds the office's change too.
    expect(boothStore.getItem("inputFloorDb")).toBe("-50");
  });

  /// The booth laptop — the one with the real setup — signs in first, before any
  /// row exists. The office laptop seeds the row with defaults a moment later.
  /// The booth's setup must win, as its unconditional upsert used to: a pull
  /// that found the office's row used to wipe every local key with nothing
  /// pushed back.
  it("does not let a second laptop's defaults replace the first laptop's setup", async () => {
    const db = new Db();
    const signedIn = (email: string) => ({
      auth: { getSession: async () => ({ data: { session: sessionFor(email) } }) },
    });
    const boothStore = storage();
    boothStore.setItem("inputFloorDb", "-45");
    boothStore.setItem("captionLineCount", "8");
    const booth = new Account({
      storage: boothStore,
      client: fakeClient(db, signedIn("booth@church.org")).client as never,
    });
    await booth.init(); // no row yet: the booth is the seed, and schedules itself

    // Before the booth's debounce fires, the office seeds the row.
    const officeStore = storage();
    const office = new Account({
      storage: officeStore,
      client: fakeClient(db, signedIn("office@church.org")).client as never,
    });
    await office.init();
    officeStore.setItem("defaultVolume", "0.5");
    await flushSync(office);
    expect(db.rows("console_config")).toHaveLength(1);

    // Now the booth's seed lands on a row that exists: insert → 23505 → merge.
    await flushSync(booth);
    await flushSync(booth);

    expect(boothStore.getItem("inputFloorDb")).toBe("-45");
    expect(boothStore.getItem("captionLineCount")).toBe("8");
    const row = db.rows("console_config")[0]?.["config"] as Record<string, string>;
    expect(row["inputFloorDb"]).toBe("-45");
    expect(row["captionLineCount"]).toBe("8");
    expect(row["defaultVolume"]).toBe("0.5"); // the office's one setting survives too
  });

  /// The hourly token refresh re-pulls the row. An edit made in the two seconds
  /// before that must not be thrown away by the pull.
  it("does not lose an edit still inside the debounce when the row is re-read", async () => {
    const db = new Db();
    const store = storage();
    store.setItem("inputFloorDb", "-45");
    const fake = fakeClient(db);
    const account = new Account({ storage: store, client: fake.client as never });
    await account.init();
    fake.fire("SIGNED_IN", "a@church.org");
    await settle();
    await flushSync(account);

    store.setItem("inputFloorDb", "-52"); // pending, not yet pushed
    fake.fire("TOKEN_REFRESHED", "a@church.org"); // re-pulls the row
    await settle();
    await settle();

    expect(store.getItem("inputFloorDb")).toBe("-52");
    await flushSync(account);
    expect((db.rows("console_config")[0]?.["config"] as Record<string, string>)["inputFloorDb"]).toBe("-52");
  });
});

/// The church wifi follows the account like any church setting, with three
/// failure modes ruled out: a laptop that never had it erasing it elsewhere, a
/// stale laptop writing an old one back, and a fresh edit lost to a re-read.
describe("the church wifi across laptops", () => {
  const signedIn = (email: string) => ({
    auth: { getSession: async () => ({ data: { session: sessionFor(email) } }) },
  });
  const laptop = (db: Db, email: string) => {
    const store = storage();
    const account = new Account({
      storage: store,
      client: fakeClient(db, signedIn(email)).client as never,
    });
    return { store, account };
  };
  const rowConfig = (db: Db) => db.rows("console_config")[0]?.["config"] as Record<string, string>;

  it("reaches a second machine, and a machine without it never erases it", async () => {
    const db = new Db();
    const office = laptop(db, "office@church.org");
    office.store.setItem("wifiSsid", "Church Guest");
    office.store.setItem("wifiPassword", "psalm 23 ");
    await office.account.init();
    await flushSync(office.account);

    // The desk has never typed a wifi, and changes something else.
    const desk = laptop(db, "desk@church.org");
    await desk.account.init();
    expect(desk.store.getItem("wifiSsid")).toBe("Church Guest");
    expect(desk.store.getItem("wifiPassword")).toBe("psalm 23 ");
    desk.store.setItem("captionLineCount", "8");
    await flushSync(desk.account);

    expect(rowConfig(db)).toMatchObject({ wifiSsid: "Church Guest", wifiPassword: "psalm 23 " });
  });

  it("sends up a wifi that was set before the row carried one", async () => {
    // The church row predates wifi sync; this laptop has the wifi locally.
    const db = new Db();
    db.rows("console_config").push({
      church_id: "c1",
      config: { inputFloorDb: "-45" },
      updated_at: db.stamp(),
    });
    const office = laptop(db, "office@church.org");
    office.store.setItem("wifiSsid", "Church Guest");
    office.store.setItem("wifiPassword", "pw");
    await office.account.init();
    expect(office.store.getItem("wifiSsid")).toBe("Church Guest");
    await flushSync(office.account);
    expect(rowConfig(db)).toMatchObject({ wifiSsid: "Church Guest", wifiPassword: "pw" });
  });

  it("does not let a stale laptop's unrelated edit revert a newer wifi", async () => {
    const db = new Db();
    const office = laptop(db, "office@church.org");
    office.store.setItem("wifiSsid", "Old Net");
    office.store.setItem("wifiPassword", "old-pass");
    await office.account.init();
    await flushSync(office.account);
    const booth = laptop(db, "booth@church.org");
    await booth.account.init();
    expect(booth.store.getItem("wifiSsid")).toBe("Old Net");

    // Office changes the wifi; the booth, unaware, changes the caption count.
    office.store.setItem("wifiSsid", "New Net");
    office.store.setItem("wifiPassword", "new-pass");
    await flushSync(office.account);
    booth.store.setItem("captionLineCount", "8");
    await flushSync(booth.account);
    await flushSync(booth.account);

    expect(rowConfig(db)).toMatchObject({
      wifiSsid: "New Net",
      wifiPassword: "new-pass",
      captionLineCount: "8",
    });
    expect(booth.store.getItem("wifiSsid")).toBe("New Net");
    expect(booth.store.getItem("wifiPassword")).toBe("new-pass");
  });

  it("never ends up with one laptop's network name and another's password", async () => {
    const db = new Db();
    const office = laptop(db, "office@church.org");
    office.store.setItem("wifiSsid", "Old Net");
    office.store.setItem("wifiPassword", "old-pass");
    await office.account.init();
    await flushSync(office.account);
    const booth = laptop(db, "booth@church.org");
    await booth.account.init();

    // Office moves to a new network; the booth, unaware, fixes only a password.
    office.store.setItem("wifiSsid", "New Net");
    office.store.setItem("wifiPassword", "new-pass");
    await flushSync(office.account);
    booth.store.setItem("wifiPassword", "booth-pass");
    await flushSync(booth.account);
    await flushSync(booth.account);

    // The booth's edit is the newer one, and it wins whole: its own name with
    // its own password, never "New Net" with "booth-pass".
    const row = rowConfig(db);
    expect([row["wifiSsid"], row["wifiPassword"]]).toEqual(["Old Net", "booth-pass"]);
  });

  it("keeps a wifi edit still inside the debounce when the row is re-read", async () => {
    const db = new Db();
    const store = storage();
    store.setItem("wifiSsid", "Old Net");
    store.setItem("wifiPassword", "old-pass");
    const fake = fakeClient(db);
    const account = new Account({ storage: store, client: fake.client as never });
    await account.init();
    fake.fire("SIGNED_IN", "a@church.org");
    await settle();
    await flushSync(account);

    store.setItem("wifiSsid", "New Net"); // pending, not yet pushed
    fake.fire("TOKEN_REFRESHED", "a@church.org");
    await settle();
    await settle();

    expect(store.getItem("wifiSsid")).toBe("New Net");
    expect(store.getItem("wifiPassword")).toBe("old-pass");
    await flushSync(account);
    expect(rowConfig(db)).toMatchObject({ wifiSsid: "New Net", wifiPassword: "old-pass" });
  });

  it("carries a removal to the other laptops", async () => {
    const db = new Db();
    const office = laptop(db, "office@church.org");
    office.store.setItem("wifiSsid", "Church Guest");
    office.store.setItem("wifiPassword", "pw");
    await office.account.init();
    await flushSync(office.account);
    const booth = laptop(db, "booth@church.org");
    await booth.account.init();

    office.store.setItem("wifiSsid", ""); // what Settings writes for a cleared name
    office.store.removeItem("wifiPassword");
    await flushSync(office.account);

    const later = laptop(db, "booth@church.org");
    later.store.setItem("wifiSsid", "Church Guest");
    later.store.setItem("wifiPassword", "pw");
    await later.account.init();
    expect(later.store.getItem("wifiSsid")).toBe("");
    expect(later.store.getItem("wifiPassword")).toBeNull();
  });
});

describe("the steps around creating an account", () => {
  /// A database where this account belongs to no organization yet.
  const noOrg = () => {
    const db = new Db();
    db.tables.set("memberships", []);
    return db;
  };

  /// Confirmation is an instruction, not a failure. It used to be reported
  /// through the `error` state, in the error's red, under the sign-in form.
  it("tells a new operator to confirm their address, and lets them back to sign in", async () => {
    const fake = fakeClient(new Db(), {
      auth: { signUp: async () => ({ data: { session: null }, error: null }) },
    });
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();

    await account.signUp("new@church.org", "a-long-enough-password");
    expect(account.state).toEqual({ kind: "confirm-sent", email: "new@church.org" });

    account.backToSignIn();
    expect(account.state).toEqual({ kind: "signed-out" });
  });

  it("leaves the reset notice for the sign-in form when asked", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    await account.sendPasswordReset("operator@example.org");

    account.backToSignIn();

    expect(account.state).toEqual({ kind: "signed-out" });
  });

  /// THE ONE THAT MATTERS. A refused organization used to land on `error`,
  /// which shows the sign-in form — to someone who is signed in. Signing in
  /// again brought them straight back to the naming step with the reason gone.
  it("keeps the operator on the naming step when the organization is refused", async () => {
    const fake = fakeClient(noOrg());
    (fake.client as unknown as { rpc: unknown }).rpc = async () => ({
      data: null,
      error: { message: "That name is taken." },
    });
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    fake.fire("SIGNED_IN", "new@church.org");
    await settle();
    expect(account.state).toEqual({ kind: "no-church", email: "new@church.org" });

    const why = await account.createChurch("Grace Church");

    expect(why).toBe("That name is taken.");
    expect(account.state).toEqual({ kind: "no-church", email: "new@church.org" });
  });

  it("keeps the operator on the naming step when the request never lands", async () => {
    const fake = fakeClient(noOrg());
    (fake.client as unknown as { rpc: unknown }).rpc = async () => {
      throw new Error("Failed to fetch");
    };
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    fake.fire("SIGNED_IN", "new@church.org");
    await settle();

    expect(await account.createChurch("Grace Church")).toBe("Failed to fetch");
    expect(account.state.kind).toBe("no-church");
  });

  it("signs the operator in once the organization exists", async () => {
    const fake = fakeClient(noOrg());
    (fake.client as unknown as { rpc: unknown }).rpc = async () => ({
      data: { id: "c1", name: "Grace Church" },
      error: null,
    });
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    fake.fire("SIGNED_IN", "new@church.org");
    await settle();

    expect(await account.createChurch("Grace Church")).toBeNull();
    expect(account.state).toMatchObject({ kind: "signed-in", church: { id: "c1" } });
  });
});

describe("the stored event log", () => {
  const line = (n: number) => ({
    id: `e${n}`,
    churchId: "c1",
    sessionId: "s1",
    atMs: Date.UTC(2026, 10, 22, 10, 0, n),
    seq: n,
    kind: "state" as const,
    message: `line ${n}`,
  });

  async function signedIn(rpc?: (name: string, args: unknown) => unknown) {
    const fake = fakeClient();
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const signals: AbortSignal[] = [];
    // The shape supabase-js gives: a builder that takes an abort signal and is
    // then awaited.
    (fake.client as unknown as { rpc: unknown }).rpc = (name: string, args: Record<string, unknown>) => ({
      abortSignal: (signal: AbortSignal) => {
        signals.push(signal);
        calls.push({ name, args });
        return (async () => (rpc ? rpc(name, args) : { data: "stored", error: null }))();
      },
    });
    const account = new Account({ storage: storage(), client: fake.client as never });
    await account.init();
    fake.fire("SIGNED_IN", "operator@example.org");
    await settle();
    expect(account.state.kind).toBe("signed-in");
    return { account, fake, calls, signals };
  }

  it("sends a batch through the one function, in the shape it reads", async () => {
    const { account, calls } = await signedIn();
    expect(await account.storeEvents("c1", [line(1)])).toBe("stored");
    expect(calls).toEqual([
      {
        name: "log_console_events",
        args: {
          church: "c1",
          entries: [
            { id: "e1", session_id: "s1", at: "2026-11-22T10:00:01.000Z", seq: 1, kind: "state", message: "line 1" },
          ],
        },
      },
    ]);
  });

  it("asks for a retry whenever the answer might be different later", async () => {
    // Offline: supabase-js reports a failed fetch as an error with no code.
    let { account } = await signedIn(() => ({ data: null, error: { message: "TypeError: Failed to fetch" } }));
    expect(await account.storeEvents("c1", [line(1)])).toBe("retry");
    // A database that has not had the migration yet.
    ({ account } = await signedIn(() => ({ data: null, error: { message: "not found", code: "PGRST202" } })));
    expect(await account.storeEvents("c1", [line(1)])).toBe("retry");
    // The sign-in lapsed, or the membership is not (yet) there.
    ({ account } = await signedIn(() => ({ data: null, error: { message: "denied", code: "42501" } })));
    expect(await account.storeEvents("c1", [line(1)])).toBe("retry");
    // A request that throws rather than answering.
    ({ account } = await signedIn(() => {
      throw new Error("network");
    }));
    expect(await account.storeEvents("c1", [line(1)])).toBe("retry");
    // An answer this build does not know.
    ({ account } = await signedIn(() => ({ data: null, error: null })));
    expect(await account.storeEvents("c1", [line(1)])).toBe("retry");
  });

  it("gives up on a request that never answers, and ends it rather than leaving it open", async () => {
    const { account, signals } = await signedIn(() => new Promise(() => {}));
    const answer = account.storeEvents("c1", [line(1)]);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(await answer).toBe("retry");
    expect(signals[0]!.aborted).toBe(true);
  });

  it("does not abort a request that answered in time", async () => {
    const { account, signals } = await signedIn();
    expect(await account.storeEvents("c1", [line(1)])).toBe("stored");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(signals[0]!.aborted).toBe(false);
  });

  it("drops only what the server will refuse every time", async () => {
    let { account } = await signedIn(() => ({ data: "limit", error: null }));
    expect(await account.storeEvents("c1", [line(1)])).toBe("drop");
    ({ account } = await signedIn(() => ({ data: null, error: { message: "bad uuid", code: "22P02" } })));
    expect(await account.storeEvents("c1", [line(1)])).toBe("drop");
  });

  it("does not send one organization's lines while another is signed in, or while signed out", async () => {
    const { account, calls, fake } = await signedIn();
    expect(await account.storeEvents("someone-else", [line(1)])).toBe("retry");
    fake.fire("SIGNED_OUT", null);
    await settle();
    expect(await account.storeEvents("c1", [line(1)])).toBe("retry");
    expect(calls).toHaveLength(0);
  });

  it("reads the organization's past sessions and one session's lines", async () => {
    const { account, fake } = await signedIn();
    fake.db.tables.set("console_sessions", [
      { church_id: "c1", session_id: "s1", started_at: "2026-11-22T10:00:00Z", ended_at: "2026-11-22T11:30:00Z", lines: 42, errors: 3 },
      { church_id: "c1", session_id: null, started_at: "nonsense", ended_at: "nonsense", lines: 1, errors: 0 },
      { church_id: "c2", session_id: "other", started_at: "2026-11-22T10:00:00Z", ended_at: "2026-11-22T11:30:00Z", lines: 9, errors: 0 },
    ]);
    fake.db.tables.set("console_events", [
      { church_id: "c1", session_id: "s1", at: "2026-11-22T10:00:00Z", kind: "state", message: "session started" },
      { church_id: "c1", session_id: "s1", at: "2026-11-22T10:20:00Z", kind: "error", message: "Korean: stalled" },
      { church_id: "c1", session_id: "s1", at: "2026-11-22T10:21:00Z", kind: "mystery", message: "from a newer build" },
      { church_id: "c1", session_id: "s2", at: "2026-11-22T10:00:00Z", kind: "state", message: "another session" },
    ]);

    expect(await account.pastSessions()).toEqual([
      {
        id: "s1",
        startedAtMs: Date.parse("2026-11-22T10:00:00Z"),
        endedAtMs: Date.parse("2026-11-22T11:30:00Z"),
        lines: 42,
        errors: 3,
      },
    ]);
    expect(await account.sessionLines("s1")).toEqual({
      truncated: false,
      lines: [
        { atMs: Date.parse("2026-11-22T10:00:00Z"), kind: "state", message: "session started" },
        { atMs: Date.parse("2026-11-22T10:20:00Z"), kind: "error", message: "Korean: stalled" },
      ],
    });
  });

  /// THE ONE THAT MATTERS. The server returns at most a page per request, and
  /// a single read of a long session gave back its beginning: the stall near
  /// the end, which is the reason anyone opens a past session, was not there
  /// and nothing said so.
  it("reads a long session to its end, a page at a time", async () => {
    const { account, fake } = await signedIn();
    const row = (n: number) => ({
      church_id: "c1",
      session_id: "long",
      at: new Date(Date.UTC(2026, 10, 22, 10, 0, 0) + n * 1000).toISOString(),
      kind: n === 1100 ? "error" : "state",
      message: n === 1100 ? "Korean: stalled" : `line ${n}`,
    });
    fake.db.tables.set("console_events", Array.from({ length: 1200 }, (_, n) => row(n)));
    const read = (await account.sessionLines("long"))!;
    expect(read.truncated).toBe(false);
    expect(read.lines).toHaveLength(1200);
    expect(read.lines[1100]!.message).toBe("Korean: stalled");
    expect(read.lines.at(-1)!.message).toBe("line 1199");
  });

  it("says when a session is longer than it will read", async () => {
    const { account, fake } = await signedIn();
    fake.db.tables.set(
      "console_events",
      Array.from({ length: PAST_LINES_SHOWN + 5 }, (_, n) => ({
        church_id: "c1",
        session_id: "huge",
        at: "2026-11-22T10:00:00Z",
        kind: "state",
        message: `line ${n}`,
      })),
    );
    const read = (await account.sessionLines("huge"))!;
    expect(read.lines).toHaveLength(PAST_LINES_SHOWN);
    expect(read.truncated).toBe(true);
  });

  it("does not claim there is more when a session is exactly as long as it will read", async () => {
    const { account, fake } = await signedIn();
    fake.db.tables.set(
      "console_events",
      Array.from({ length: PAST_LINES_SHOWN }, (_, n) => ({
        church_id: "c1", session_id: "exact", at: "2026-11-22T10:00:00Z", kind: "state", message: `line ${n}`,
      })),
    );
    const read = (await account.sessionLines("exact"))!;
    expect(read.lines).toHaveLength(PAST_LINES_SHOWN);
    expect(read.truncated).toBe(false);
  });

  it("gives no partial session when a later page cannot be read", async () => {
    const { account, fake } = await signedIn();
    fake.db.tables.set(
      "console_events",
      Array.from({ length: 1500 }, (_, n) => ({
        church_id: "c1", session_id: "s", at: "2026-11-22T10:00:00Z", kind: "state", message: `line ${n}`,
      })),
    );
    const real = fake.client.from;
    let reads = 0;
    fake.client.from = (table: string) => {
      if (table === "console_events" && ++reads === 2) throw new Error("offline");
      return real(table);
    };
    expect(await account.sessionLines("s")).toBeNull();
  });

  it("says it could not read, rather than that there is nothing", async () => {
    const { account, fake } = await signedIn();
    fake.client.from = () => ({
      select: () => {
        throw new Error("offline");
      },
    });
    expect(await account.pastSessions()).toBeNull();
    expect(await account.sessionLines("s1")).toBeNull();
    fake.fire("SIGNED_OUT", null);
    await settle();
    expect(await account.pastSessions()).toBeNull();
  });
});
