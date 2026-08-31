/// Church accounts: who this console belongs to, and the setup that belongs
/// with them.
///
/// Strictly optional, and that is the whole design. A deployment with no
/// Supabase configured behaves exactly as the console always has — key in
/// localStorage, settings in localStorage — because the church running this on
/// a Sunday must not depend on a migration finishing first. Accounts are an
/// addition that can be rolled out one church at a time, and rolled back by
/// unsetting two environment variables.
///
/// Since the built-in key was removed on 2026-08-19, an account buys a church
/// exactly one thing: its setup follows it to another laptop. It grants no
/// access to anything of ours, because there is nothing of ours left to
/// grant — which is why the sign-in door still has a way past it.
///
/// That "setup" now optionally includes the church's API keys, and the reason
/// this file is still allowed to say the deployment holds no secrets is that
/// what crosses the wire is ciphertext the browser sealed under a passphrase
/// we never receive (lib/keyVault.ts). The methods here move an opaque string;
/// they cannot open it, and neither can anything else on this side.

import type { SupabaseClient, Session } from "@supabase/supabase-js";
import {
  applyConfig,
  configsEqual,
  snapshotConfig,
  type ConsoleConfig,
} from "./consoleConfig";
import type { KeyValueStorage } from "./settings";

export interface Church {
  id: string;
  name: string;
}

/// Where this build points, or null when accounts are not configured. The
/// publishable key is designed to ship to browsers — every table it can reach
/// is behind row-level security — so it lives in the build like any other
/// public endpoint.
export function accountEndpoint(): { url: string; key: string } | null {
  const env = import.meta.env;
  const url = env.VITE_SUPABASE_URL;
  const key = env.VITE_SUPABASE_PUBLISHABLE_KEY;
  return typeof url === "string" && url && typeof key === "string" && key ? { url, key } : null;
}

export type AccountState =
  | { kind: "unconfigured" }
  | { kind: "signed-out" }
  | { kind: "loading" }
  | { kind: "signed-in"; church: Church; email: string }
  /// Signed in to Supabase but belonging to no church — an account somebody
  /// created that nobody has attached to a desk yet. Named rather than folded
  /// into signed-out, because the fix is a person, not another sign-in attempt.
  | { kind: "no-church"; email: string }
  /// A reset email has been sent. Terminal until they open it — the console has
  /// nothing further to do, and says so rather than looking like it is working.
  | { kind: "reset-sent"; email: string }
  /// Arrived on a recovery link and owes us a new password.
  ///
  /// A state of its own, and this is the point of the whole flow: a recovery
  /// link carries a REAL session, so adopting it would sign the operator into
  /// the console and never ask for a password. The reset would appear to do
  /// nothing, and the link — which is single-use — would be spent.
  | { kind: "recovering"; email: string }
  | { kind: "error"; message: string };

/// The console's link to its church. Owns the session, the church lookup, and
/// keeping the church's configuration and this browser's in step.
export class Account {
  state: AccountState;
  /// The signed-in session's access token, or null. Kept current rather than
  /// fetched on demand because the channels need it synchronously, and
  /// supabase-js re-fires onAuthStateChange on every refresh — so this is the
  /// freshest value without anyone awaiting anything mid-service.
  accessToken: string | null = null;
  onChange: (() => void) | null = null;
  /// Created in init(), not the constructor: the Supabase library is a third
  /// of the console's bundle, and a deployment with no accounts configured —
  /// or one that has not signed in yet — should not pay for it before the
  /// first paint.
  private client: SupabaseClient | null = null;
  private readonly storage: KeyValueStorage;
  /// The configuration as the server last confirmed it. Compared against the
  /// browser's on every push so an idle console never writes.
  private pushed: ConsoleConfig | null = null;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  /// The session a recovery link arrived with, kept so updatePassword can adopt
  /// it once the new password is set. Deliberately not adopted before then.
  private recoverySession: Session | null = null;

  constructor(deps: { storage: KeyValueStorage; client?: SupabaseClient | null }) {
    this.storage = deps.storage;
    // A test may hand in a stub (or an explicit null); production decides from
    // the build's environment, and defers the client itself to init().
    if (deps.client !== undefined) this.client = deps.client;
    this.state = this.isConfigured ? { kind: "loading" } : { kind: "unconfigured" };
  }

  get isConfigured(): boolean {
    return this.client !== null || accountEndpoint() !== null;
  }

  /// Pick up an existing session (the operator signed in last Sunday and the
  /// browser kept it) and follow every later change.
  async init(): Promise<void> {
    if (!this.client) {
      const endpoint = accountEndpoint();
      if (!endpoint) return;
      const { createClient } = await import("@supabase/supabase-js");
      this.client = createClient(endpoint.url, endpoint.key);
    }
    const { data } = await this.client.auth.getSession();
    await this.adopt(data.session);
    this.client.auth.onAuthStateChange((event, session) => {
      // The event kind matters, and ignoring it was a bug: PASSWORD_RECOVERY
      // carries a session like any other, so adopting it signed the operator
      // straight into the console with their old password still in force.
      if (event === "PASSWORD_RECOVERY" && session) {
        this.recoverySession = session;
        this.set({ kind: "recovering", email: session.user.email ?? "" });
        return;
      }
      void this.adopt(session);
    });
  }

  async signIn(email: string, password: string): Promise<void> {
    if (!this.client) return;
    this.set({ kind: "loading" });
    const { error } = await this.client.auth.signInWithPassword({ email, password });
    // A failure leaves the state on the error; the success path is driven by
    // onAuthStateChange, so the church lookup happens in exactly one place.
    if (error) this.set({ kind: "error", message: error.message });
  }

  /// Create an operator account. Whether a session comes back depends on
  /// whether the project requires email confirmation, and the console handles
  /// both: with a session the operator lands on "name your church", without
  /// one they are told to confirm first. Naming the church is a separate step
  /// either way, so a confirmation round trip can never lose the name.
  async signUp(email: string, password: string): Promise<void> {
    if (!this.client) return;
    this.set({ kind: "loading" });
    const { data, error } = await this.client.auth.signUp({ email, password });
    if (error) {
      this.set({ kind: "error", message: error.message });
      return;
    }
    // No session means the project wants the address confirmed. Say so as an
    // instruction, not as a failure — nothing went wrong.
    if (!data.session) {
      this.set({
        kind: "error",
        message: "Account created. Confirm the email we sent, then sign in.",
      });
    }
  }

  /// Send the reset email, and say the same thing either way.
  ///
  /// A failure is reported as success on purpose. This form is reachable by
  /// anyone, and answering differently for an address that has an account turns
  /// it into a way to enumerate a church's operators. The only person who learns
  /// anything is the one who can open the mailbox.
  async sendPasswordReset(email: string): Promise<void> {
    if (!this.client) return;
    const trimmed = email.trim();
    if (!trimmed) {
      this.set({ kind: "error", message: "Enter the email address you signed up with." });
      return;
    }
    this.set({ kind: "loading" });
    await this.client.auth.resetPasswordForEmail(trimmed, {
      // Back to the console, not the landing page: the link's whole job is to
      // put the operator in front of the password form.
      redirectTo: new URL("/console", location.origin).toString(),
    });
    this.set({ kind: "reset-sent", email: trimmed });
  }

  /// Set the new password for an operator who arrived on a recovery link, then
  /// let them into the console.
  ///
  /// The session was held rather than adopted (see `recovering`), so this is
  /// where the ordinary sign-in path finally runs — and only after the password
  /// the link authorized has actually been replaced.
  async updatePassword(password: string): Promise<void> {
    if (!this.client) return;
    const session = this.recoverySession;
    this.set({ kind: "loading" });
    const { error } = await this.client.auth.updateUser({ password });
    if (error) {
      // Back to the form, not to the door: the link is still good, and sending
      // them to sign-in would strand someone whose password Supabase refused
      // for being too short.
      this.set({ kind: "error", message: error.message });
      return;
    }
    this.recoverySession = null;
    await this.adopt(session);
  }

  /// Name this church, for an account that has signed in and belongs to none.
  /// The server decides whether the caller may: the console cannot write these
  /// tables directly, and this is the one function that can.
  async createChurch(name: string): Promise<void> {
    if (!this.client || this.state.kind !== "no-church") return;
    const email = this.state.email;
    this.set({ kind: "loading" });
    const { data, error } = await this.client.rpc("create_church", { church_name: name });
    if (error) {
      this.set({ kind: "error", message: error.message });
      return;
    }
    const church = data as { id?: unknown; name?: unknown } | null;
    if (typeof church?.id !== "string" || typeof church.name !== "string") {
      this.set({ kind: "error", message: "The church was not created." });
      return;
    }
    // A brand-new church has no saved setup, so this browser's is the seed —
    // the same contract as an existing church's first sign-in.
    this.pushed = null;
    this.set({ kind: "signed-in", church: { id: church.id, name: church.name }, email });
    this.scheduleSync();
  }

  /// Correct the church's name. Display only — nothing about access hangs off
  /// it — so the console writes it directly rather than through a function.
  async renameChurch(name: string): Promise<void> {
    if (!this.client || this.state.kind !== "signed-in") return;
    const { church, email } = this.state;
    const trimmed = name.trim();
    if (!trimmed || trimmed === church.name) return;
    const { data, error } = await this.client
      .from("churches")
      .update({ name: trimmed })
      .eq("id", church.id)
      .select("name")
      .maybeSingle();
    if (error) {
      this.set({ kind: "error", message: error.message });
      return;
    }
    // An update the policy silently filtered returns no row. Reporting success
    // there would leave the console showing a name the database never took.
    const saved = (data as { name?: unknown } | null)?.name;
    if (typeof saved !== "string") {
      this.set({ kind: "error", message: "The name was not saved." });
      return;
    }
    this.set({ kind: "signed-in", church: { ...church, name: saved }, email });
  }

  async signOut(): Promise<void> {
    if (!this.client) return;
    // The church's settings stay in the browser on purpose. Signing out is not
    // "wipe the desk" — the volunteer may be signing out to hand the laptop
    // over, and a console that forgets its languages and gate floor at that
    // moment is worse than useless.
    await this.client.auth.signOut();
  }

  private async adopt(session: Session | null): Promise<void> {
    this.accessToken = session?.access_token ?? null;
    if (!session) {
      this.pushed = null;
      this.set({ kind: "signed-out" });
      return;
    }
    const email = session.user.email ?? "";
    const { data, error } = await this.client!
      .from("memberships")
      .select("church_id, churches(id, name)")
      .limit(1);

    if (error) {
      this.set({ kind: "error", message: error.message });
      return;
    }
    // `churches` comes back as the joined row; a membership whose church has
    // been deleted is treated as no church rather than crashing the console an
    // hour before a service.
    const row = data?.[0] as { churches?: { id?: unknown; name?: unknown } } | undefined;
    const id = row?.churches?.id;
    const name = row?.churches?.name;
    if (typeof id !== "string" || typeof name !== "string") {
      this.set({ kind: "no-church", email });
      return;
    }

    const church = { id, name };
    await this.pull(church);
    this.set({ kind: "signed-in", church, email });
  }

  /// Bring the church's saved setup into this browser. A church with no row yet
  /// (its first console) keeps whatever is already here and becomes the seed —
  /// which is what makes migrating the existing church a sign-in, not a
  /// re-typing of every setting.
  private async pull(church: Church): Promise<void> {
    const { data, error } = await this.client!
      .from("console_config")
      .select("config")
      .eq("church_id", church.id)
      .maybeSingle();

    if (error) return; // a failed read must never blank a working console
    const remote = data?.config as ConsoleConfig | undefined;
    if (remote && Object.keys(remote).length > 0) {
      applyConfig(this.storage, remote);
      this.pushed = snapshotConfig(this.storage);
    } else {
      this.pushed = null; // nothing upstream yet: this browser seeds it
    }
  }

  /// Note that settings may have changed. Cheap and safe to call on every store
  /// update: the write is debounced, and skipped entirely when nothing the
  /// church cares about actually moved.
  scheduleSync(): void {
    if (this.state.kind !== "signed-in") return;
    if (this.pushTimer !== null) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      void this.push();
    }, PUSH_DEBOUNCE_MS);
  }

  private async push(): Promise<void> {
    if (this.state.kind !== "signed-in" || !this.client) return;
    const config = snapshotConfig(this.storage);
    if (this.pushed && configsEqual(this.pushed, config)) return;
    const { error } = await this.client
      .from("console_config")
      .upsert({ church_id: this.state.church.id, config }, { onConflict: "church_id" });
    if (!error) this.pushed = config;
  }

  /// The church's sealed key blob, or null when it has never turned this on.
  /// A read failure is also null: the console must fall back to the keys in
  /// this browser, never to an error in front of a service.
  async pullSealedKeys(): Promise<string | null> {
    if (this.state.kind !== "signed-in" || !this.client) return null;
    const { data, error } = await this.client
      .from("console_keys")
      .select("sealed")
      .eq("church_id", this.state.church.id)
      .maybeSingle();
    if (error) return null;
    const sealed = (data as { sealed?: unknown } | null)?.sealed;
    return typeof sealed === "string" ? sealed : null;
  }

  /// Store the ciphertext. Returns whether it landed, because unlike a settings
  /// push this one is a promise made to an operator's face — they are about to
  /// walk to another laptop expecting their keys to be there.
  async pushSealedKeys(sealed: string): Promise<boolean> {
    if (this.state.kind !== "signed-in" || !this.client) return false;
    const { error } = await this.client
      .from("console_keys")
      .upsert({ church_id: this.state.church.id, sealed }, { onConflict: "church_id" });
    return !error;
  }

  /// Stop holding the church's keys at all. The row is deleted rather than
  /// blanked: a church switching this off is asking us not to have the
  /// ciphertext, and an empty string in a table we still own is not that.
  async clearSealedKeys(): Promise<boolean> {
    if (this.state.kind !== "signed-in" || !this.client) return false;
    const { error } = await this.client
      .from("console_keys")
      .delete()
      .eq("church_id", this.state.church.id);
    return !error;
  }

  private set(state: AccountState): void {
    this.state = state;
    this.onChange?.();
  }
}

/// Long enough that dragging the gate fader is one write rather than fifty,
/// short enough that a volunteer who sets something and closes the laptop has
/// it saved.
const PUSH_DEBOUNCE_MS = 2000;
