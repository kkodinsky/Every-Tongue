// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { Account } from "./account";

/// A Supabase client stand-in, no network.
///
/// Hand-built rather than mocked wholesale because the behaviour under test is
/// how Account REACTS to auth events — so the fake's job is to let a test fire
/// one and then assert on Account's own state, never on the fake's calls.
function fakeClient(overrides: Record<string, unknown> = {}) {
  let listener: ((event: string, session: unknown) => void) | null = null;
  const calls: {
    resetFor?: string;
    resetOptions?: unknown;
    updated?: unknown;
    upserts: number;
  } = { upserts: 0 };

  const membershipRows = [{ church_id: "c1", churches: { id: "c1", name: "Example Church" } }];

  const client = {
    auth: {
      getSession: async () => ({ data: { session: null } }),
      onAuthStateChange: (fn: (event: string, session: unknown) => void) => {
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
      ...(overrides.auth as object | undefined),
    },
    from: () => ({
      select: () => ({
        limit: async () => ({ data: membershipRows, error: null }),
        eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
      }),
      upsert: async () => {
        calls.upserts += 1;
        return { error: null };
      },
    }),
  };

  return {
    client: client as never,
    calls,
    fire(event: string, email: string | null) {
      listener?.(
        event,
        email === null ? null : { access_token: "tok", user: { email } },
      );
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

/// The account's event handling is async inside a sync callback, so a tick has
/// to pass before its state is settled.
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("password recovery", () => {
  /// THE ONE THAT MATTERS. A recovery link carries a real session, and
  /// onAuthStateChange used to ignore the event kind and adopt every session it
  /// saw — so clicking "reset my password" signed the operator into the console
  /// and never asked for a new password. The reset appeared to do nothing, and
  /// the link was spent.
  it("does not sign the operator in when they arrive on a recovery link", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client });
    await account.init();

    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();

    expect(account.state.kind).toBe("recovering");
  });

  it("carries the address through, so the form can say whose password this is", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client });
    await account.init();

    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();

    expect(account.state).toEqual({ kind: "recovering", email: "operator@example.org" });
  });

  /// An ordinary sign-in must still land in the console — the recovery branch
  /// must not swallow every session.
  it("still adopts an ordinary sign-in", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client });
    await account.init();

    fake.fire("SIGNED_IN", "operator@example.org");
    await settle();

    expect(account.state.kind).toBe("signed-in");
  });

  it("asks Supabase to send the reset, and points the link at this console", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client });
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
    const fake = fakeClient({
      auth: { resetPasswordForEmail: async () => ({ error: { message: "User not found" } }) },
    });
    const account = new Account({ storage: storage(), client: fake.client });
    await account.init();

    await account.sendPasswordReset("nobody@example.com");

    expect(account.state).toEqual({ kind: "reset-sent", email: "nobody@example.com" });
  });

  it("sets the new password and leaves the operator signed in", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client });
    await account.init();
    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();

    await account.updatePassword("a-long-enough-passphrase");

    expect(fake.calls.updated).toEqual({ password: "a-long-enough-passphrase" });
    expect(account.state.kind).toBe("signed-in");
  });

  it("reports a refused password instead of pretending it was set", async () => {
    const fake = fakeClient({
      auth: { updateUser: async () => ({ error: { message: "Password should be at least 6 characters" } }) },
    });
    const account = new Account({ storage: storage(), client: fake.client });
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
    const account = new Account({ storage: storage(), client: fake.client });
    await account.init();
    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();

    vi.useFakeTimers();
    account.scheduleSync();
    await vi.advanceTimersByTimeAsync(2100); // past the push debounce
    vi.useRealTimers();

    expect(fake.calls.upserts).toBe(0);
  });

  /// The mirror of the above: once the password is set and the operator is
  /// properly signed in, syncing must work again — a guard that never lifts
  /// would silently stop a church's settings from ever being saved.
  it("resumes writing settings once the reset completes", async () => {
    const fake = fakeClient();
    const account = new Account({ storage: storage(), client: fake.client });
    await account.init();
    fake.fire("PASSWORD_RECOVERY", "operator@example.org");
    await settle();
    await account.updatePassword("a-long-enough-passphrase");

    vi.useFakeTimers();
    account.scheduleSync();
    await vi.advanceTimersByTimeAsync(2100);
    vi.useRealTimers();

    expect(fake.calls.upserts).toBe(1);
  });
});
