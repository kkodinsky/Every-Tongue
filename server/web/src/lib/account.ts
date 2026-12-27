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
  changedKeys,
  configsEqual,
  confirmedConfig,
  noteRoomLanguages,
  roomLanguagesDropped,
  snapshotConfig,
  type ConsoleConfig,
} from "./consoleConfig";
import type { KeyValueStorage } from "./settings";
import { withinMs } from "./timing";
import type { Billing, BillingProduct } from "./billing";
import type { HeldEvent, UploadResult } from "./eventOutbox";
import type { ShareResult, TranscriptLine } from "./transcripts";

export interface Church {
  id: string;
  name: string;
  /// Included translation time left, in seconds (see setup.ts IncludedTime).
  /// Read-only from here: only the server's balance functions write it.
  translationSeconds?: number;
  trialGranted?: boolean;
  /// What the organization has paid for (lib/billing.ts). Absent until read,
  /// and on a database without the billing columns.
  billing?: Billing;
}

/// A session the organization ran, as the stored event log knows it: the lines
/// that share one session id (see 20261122180000_console_events.sql).
export interface PastSession {
  id: string;
  startedAtMs: number;
  endedAtMs: number;
  lines: number;
  errors: number;
}

/// One stored line of a past session, in the shape the Live screen's log
/// already draws.
export interface PastLine {
  atMs: number;
  kind: "state" | "error" | "device";
  message: string;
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
  /// Signed up on a project that confirms addresses: nothing failed, the
  /// operator just has a link to open before they can sign in.
  | { kind: "confirm-sent"; email: string }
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
  /// After the church's row has been written into this browser's storage — on
  /// every pull, not only sign-in (a token refresh or a lost write race pulls
  /// without changing state), so the console can re-read what it caches.
  onRemoteApplied: (() => void) | null = null;
  /// Created in init(), not the constructor: the Supabase library is a third
  /// of the console's bundle, and a deployment with no accounts configured —
  /// or one that has not signed in yet — should not pay for it before the
  /// first paint.
  private client: SupabaseClient | null = null;
  private readonly storage: KeyValueStorage;
  /// The configuration as the server last confirmed it. Compared against the
  /// browser's on every push so an idle console never writes.
  private pushed: ConsoleConfig | null = null;
  /// The row's `updated_at` as this browser last read it, or null when it has
  /// never seen a row. Every write is conditional on it — see push() — which is
  /// what turns two open laptops from last-writer-wins into a merge.
  private seenAt: string | null = null;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  /// Writes, one after another. A slow network with a fast operator can
  /// otherwise have two writes racing, and the one that started earlier — with
  /// the older setup — can be the one that lands last.
  private pushChain: Promise<void> = Promise.resolve();
  /// The session a recovery link arrived with, kept so updatePassword can adopt
  /// it once the new password is set. Deliberately not adopted before then.
  private recoverySession: Session | null = null;
  /// Whether this page load came from a recovery link, read from the URL once
  /// before any auth event can fire. The library announces a recovery with a
  /// PASSWORD_RECOVERY event, but it also hands the very same session back from
  /// getSession() and INITIAL_SESSION with no such label — so the URL, not the
  /// event, is what tells those two apart.
  private arrivedOnRecoveryLink = false;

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
      // Pinned, not defaulted: recoveryLinkInUrl() below reads the recovery
      // marker out of the URL fragment, which is where the IMPLICIT flow puts
      // it. Under PKCE the link carries `?code=` and the type lives in
      // storage, so the two must change together — naming the flow here is
      // what makes that a one-line edit rather than a silent regression.
      this.client = createClient(endpoint.url, endpoint.key, {
        auth: { flowType: "implicit" },
      });
    }
    this.arrivedOnRecoveryLink = recoveryLinkInUrl();
    // Subscribe BEFORE asking for the session. The library fires
    // PASSWORD_RECOVERY on a timer as soon as it has parsed the link, and
    // getSession() plus the church lookup below is a network round trip — long
    // enough for that event to fire into an empty listener list and be gone.
    // That was how the recovery form went missing in production while the
    // test, whose fake fired the event late, stayed green.
    this.client.auth.onAuthStateChange((event, session) => {
      // While a recovery is held, nothing else moves the account: the
      // USER_UPDATED that updateUser fires before it returns would otherwise
      // adopt the session a second time, alongside updatePassword's own.
      if (this.recoverySession && event !== "PASSWORD_RECOVERY") return;
      // The event kind matters, and ignoring it was a bug: PASSWORD_RECOVERY
      // carries a session like any other, so adopting it signed the operator
      // straight into the console with their old password still in force. The
      // same session also arrives unlabelled as INITIAL_SESSION, hence the URL.
      if (session && (event === "PASSWORD_RECOVERY" || this.arrivedOnRecoveryLink)) {
        this.holdForRecovery(session);
        return;
      }
      void this.adopt(session);
    });
    const { data } = await this.client.auth.getSession();
    if (this.recoverySession) return; // the event beat us to it
    if (data.session && this.arrivedOnRecoveryLink) {
      this.holdForRecovery(data.session);
      return;
    }
    await this.adopt(data.session);
  }

  /// A recovery link's session is still held: the operator owes a new
  /// password, whatever `state` says — a refused password leaves it at
  /// `error`, and the door must keep showing the new-password form.
  get recoveryPending(): boolean {
    return this.recoverySession !== null;
  }

  private holdForRecovery(session: Session): void {
    this.recoverySession = session;
    this.set({ kind: "recovering", email: session.user.email ?? "" });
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
  /// both: with a session the operator lands on "name your organization", without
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
    if (!data.session) this.set({ kind: "confirm-sent", email });
  }

  /// Leave a "check your email" notice for the sign-in form. Neither notice
  /// had a way back: someone who mistyped their address, or who had already
  /// opened the link in another tab, could only reload the page.
  backToSignIn(): void {
    if (this.state.kind === "reset-sent" || this.state.kind === "confirm-sent") {
      this.set({ kind: "signed-out" });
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
    // The hold stays up through the call: updateUser fires USER_UPDATED into
    // the listener before it returns, and the hold is what makes the listener
    // leave that event alone so the session is adopted exactly once, here.
    const { error } = await this.client.auth.updateUser({ password });
    if (error) {
      // Back to the form, not to the door: the link is still good, and sending
      // them to sign-in would strand someone whose password Supabase refused
      // for being too short.
      this.set({ kind: "error", message: error.message });
      return;
    }
    this.recoverySession = null;
    this.arrivedOnRecoveryLink = false;
    await this.adopt(session);
  }

  /// Name this church, for an account that has signed in and belongs to none.
  /// The server decides whether the caller may: the console cannot write these
  /// tables directly, and this is the one function that can.
  async createChurch(name: string): Promise<string | null> {
    if (!this.client || this.state.kind !== "no-church") return null;
    const email = this.state.email;
    this.set({ kind: "loading" });
    let result: { data: unknown; error: { message: string } | null };
    try {
      result = await this.client.rpc("create_church", { church_name: name });
    } catch (e) {
      result = { data: null, error: { message: e instanceof Error ? e.message : String(e) } };
    }
    const church = result.data as { id?: unknown; name?: unknown } | null;
    if (result.error || typeof church?.id !== "string" || typeof church.name !== "string") {
      // Back to the naming step, not to `error`: that state shows the sign-in
      // form, and this operator IS signed in — signing in again could only
      // land them here once more, with the reason gone.
      this.set({ kind: "no-church", email });
      return result.error?.message ?? "The organization was not created. Try again.";
    }
    // A brand-new church has no saved setup, so this browser's is the seed —
    // the same contract as an existing church's first sign-in.
    this.pushed = null;
    this.set({ kind: "signed-in", church: { id: church.id, name: church.name }, email });
    this.scheduleSync();
    // The trial and the plan line, as on any sign-in: a new organization is
    // exactly the one that needs to see its 30 minutes and what they open.
    void this.refreshIncluded();
    void this.refreshBilling();
    return null;
  }

  /// Correct the church's name. Display only — nothing about access hangs off
  /// it — so the console writes it directly rather than through a function.
  ///
  /// Resolves to null when saved, or to why not. A failure does NOT move the
  /// account off `signed-in`: it used to set `error`, which is a state the
  /// door blocks on — a rename that failed mid-service put the sign-in wall
  /// over the console.
  async renameChurch(name: string): Promise<string | null> {
    if (!this.client || this.state.kind !== "signed-in") return null;
    const { church, email } = this.state;
    const trimmed = name.trim();
    if (!trimmed || trimmed === church.name) return null;
    const { data, error } = await this.client
      .from("churches")
      .update({ name: trimmed })
      .eq("id", church.id)
      .select("name")
      .maybeSingle();
    if (error) return error.message;
    // An update the policy silently filtered returns no row. Reporting success
    // there would leave the console showing a name the database never took.
    const saved = (data as { name?: unknown } | null)?.name;
    if (typeof saved !== "string") return "The name was not saved.";
    this.set({ kind: "signed-in", church: { ...church, name: saved }, email });
    return null;
  }

  async signOut(): Promise<void> {
    if (!this.client) return;
    // The church's settings stay in the browser on purpose. Signing out is not
    // "wipe the desk" — the volunteer may be signing out to hand the laptop
    // over, and a console that forgets its languages and gate floor at that
    // moment is worse than useless.
    //
    // `local`, not the library's default `global`: global revokes every
    // device's refresh token, so signing out of the office laptop on Tuesday
    // would sign the booth laptop out within the hour — with nothing on its
    // screen to say why its settings had quietly stopped syncing.
    await this.client.auth.signOut({ scope: "local" });
  }

  private async adopt(session: Session | null): Promise<void> {
    // A recovery is in progress; whatever session this is, it is not one to
    // sign in with. updatePassword clears the hold before it calls adopt.
    if (this.recoverySession) return;
    this.accessToken = session?.access_token ?? null;
    if (!session) {
      this.pushed = null;
      this.seenAt = null;
      this.set({ kind: "signed-out" });
      return;
    }
    const email = session.user.email ?? "";
    // Bounded, because this is the first thing the gate waits on and a hung
    // request here would leave it saying "Working…" with no way in. The church
    // network has already been seen to swallow a hostname; the console must
    // not depend on Supabase answering to let anyone reach the sound desk.
    let lookup: { data: unknown; error: { message: string } | null } | typeof TIMED_OUT;
    try {
      lookup = await withinMs(
        // Oldest first, the same order api/gemini-token.ts asks for: a user
        // with a second membership (added by hand) must see the organization
        // that is billed.
        this.client!
          .from("memberships")
          .select("church_id, churches(id, name)")
          .order("created_at", { ascending: true })
          .limit(1),
        LOOKUP_TIMEOUT_MS,
        TIMED_OUT,
      );
    } catch (e) {
      lookup = { data: null, error: { message: e instanceof Error ? e.message : String(e) } };
    }
    // Already through the door as this user: the lookup that failed was a
    // re-check on a token refresh (the library fires one about hourly), not a
    // sign-in. Dropping to `error` here raised the sign-in wall over a
    // running service — feeds still translating, no tally, no End Session.
    const already = this.state.kind === "signed-in" && this.state.email === email;
    if (lookup === TIMED_OUT) {
      if (already) return;
      this.settle({
        kind: "error",
        message: "Could not reach the account service. Check the connection and sign in again.",
      });
      return;
    }
    const { data: rows, error } = lookup;
    const data = rows as { churches?: { id?: unknown; name?: unknown } }[] | null;

    if (error) {
      if (already) return;
      this.settle({ kind: "error", message: error.message });
      return;
    }
    // `churches` comes back as the joined row; a membership whose church has
    // been deleted is treated as no church rather than crashing the console an
    // hour before a service.
    const row = data?.[0];
    const id = row?.churches?.id;
    const name = row?.churches?.name;
    if (typeof id !== "string" || typeof name !== "string") {
      this.settle({ kind: "no-church", email });
      return;
    }

    const church = { id, name };
    await this.pull(church);
    this.settle({ kind: "signed-in", church, email });
    void this.refreshIncluded();
    void this.refreshBilling();
    // Back from Stripe: the webhook that records the payment can land a few
    // seconds after the browser does, so the plan is read again until it has.
    if (typeof location !== "undefined" && new URLSearchParams(location.search).get("billing") === "done") {
      for (const ms of [3000, 8000, 20000]) setTimeout(() => void this.refreshBilling(), ms);
    }
  }

  /// Included translation time, read on its own rather than in the sign-in
  /// lookup: a database without the balance columns yet (or a blip) must cost
  /// the console its included-time line, never its sign-in. Called after
  /// sign-in and after every session that spent or returned time.
  async refreshIncluded(): Promise<void> {
    if (!this.client || this.state.kind !== "signed-in") return;
    const church = this.state.church;
    try {
      const { data, error } = await this.client
        .from("churches")
        .select("translation_seconds, trial_granted")
        .eq("id", church.id)
        .limit(1);
      const row = (data as { translation_seconds?: unknown; trial_granted?: unknown }[] | null)?.[0];
      if (error || !row || typeof row.translation_seconds !== "number") return;
      if (this.state.kind !== "signed-in" || this.state.church.id !== church.id) return;
      this.set({
        ...this.state,
        church: {
          ...this.state.church,
          translationSeconds: row.translation_seconds,
          trialGranted: row.trial_granted === true,
        },
      });
    } catch {
      /* the line stays as it was */
    }
  }

  /// The plan, read on its own for the same reason as refreshIncluded: a
  /// database without the billing columns costs the console this line, never
  /// its sign-in. `room_access` is computed by Postgres (the billing
  /// migration), so the console says exactly what the server will do.
  async refreshBilling(): Promise<void> {
    if (!this.client || this.state.kind !== "signed-in") return;
    const church = this.state.church;
    try {
      const { data, error } = await this.client
        .from("churches")
        .select(
          "plan, plan_status, plan_period_end, plan_past_due_since, plan_cancel_at_period_end, pass_until, stripe_customer_id, room_access",
        )
        .eq("id", church.id)
        .limit(1);
      const row = (data as Record<string, unknown>[] | null)?.[0];
      if (error || !row) return;
      if (this.state.kind !== "signed-in" || this.state.church.id !== church.id) return;
      const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
      const plan = row["plan"];
      this.set({
        ...this.state,
        church: {
          ...this.state.church,
          billing: {
            plan: plan === "byok" || plan === "managed" || plan === "comp" ? plan : null,
            status: text(row["plan_status"]),
            periodEnd: text(row["plan_period_end"]),
            pastDueSince: text(row["plan_past_due_since"]),
            cancelAtPeriodEnd: row["plan_cancel_at_period_end"] === true,
            passUntil: text(row["pass_until"]),
            roomAccess: row["room_access"] === true,
            hasCustomer: text(row["stripe_customer_id"]) !== null,
          },
        },
      });
    } catch {
      /* the line stays as it was */
    }
  }

  /// A Stripe page to send this browser to: Checkout for `product`, or the
  /// customer portal. Returns the URL, or an error code the screen words.
  async billingPage(
    request: { action: "checkout"; product: BillingProduct; languages?: number } | { action: "portal" },
  ): Promise<{ url: string } | { error: string }> {
    if (!this.accessToken) return { error: "not_signed_in" };
    try {
      const response = await fetch("/api/billing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...request, auth: this.accessToken }),
      });
      const body = (await response.json().catch(() => ({}))) as { url?: unknown; error?: unknown };
      if (response.ok && typeof body.url === "string") return { url: body.url };
      return { error: typeof body.error === "string" ? body.error : `http_${response.status}` };
    } catch {
      return { error: "offline" };
    }
  }

  /// set(), for the states adopt() reaches after an await. A recovery event can
  /// land while the church was being looked up, and every one of those
  /// branches — timed out, error, no church, signed in — would otherwise write
  /// over the recovery form. One guard here instead of one per branch.
  private settle(state: AccountState): void {
    if (this.recoverySession) return;
    this.set(state);
  }

  /// Bring the church's saved setup into this browser. A church with no row yet
  /// (its first console) keeps whatever is already here and becomes the seed —
  /// which is what makes migrating the existing church a sign-in, not a
  /// re-typing of every setting.
  private async pull(church: Church): Promise<void> {
    const { data, error } = await this.client!
      .from("console_config")
      .select("config, updated_at")
      .eq("church_id", church.id)
      .maybeSingle();

    if (error) return; // a failed read must never blank a working console
    const row = data as { config?: unknown; updated_at?: unknown } | null;
    this.seenAt = typeof row?.updated_at === "string" ? row.updated_at : null;
    const remote = row?.config as ConsoleConfig | undefined;
    if (remote && Object.keys(remote).length > 0) {
      this.takeRemote(church.id, remote);
    } else {
      // Nothing upstream yet: this browser seeds it — and seeds it NOW, not on
      // its next edit. While the row is empty, nothing here counts as pending
      // (see takeRemote), so a second laptop seeding first would have replaced
      // this one's whole setup at its next pull. Writing at once closes that
      // window to the debounce.
      this.pushed = null;
      if (Object.keys(snapshotConfig(this.storage)).length > 0) this.scheduleSync();
    }
  }

  /// Make the church's stored setup this browser's — without losing an edit made
  /// here that has not been written yet.
  ///
  /// A pull is not only a sign-in. It also runs on every token refresh and
  /// whenever a write finds another laptop got there first, and at either
  /// moment the operator may be mid-edit with the debounce still counting. The
  /// keys that changed here since the last confirmed write are re-applied over
  /// the remote copy and scheduled to go up, so the other laptop's change and
  /// this one's both survive. On a first sign-in there is no confirmed write,
  /// so nothing is pending and the church's setup replaces the browser's — the
  /// contract that makes a new volunteer's machine the desk as it was left.
  private takeRemote(churchId: string, remote: ConsoleConfig): void {
    const local = snapshotConfig(this.storage);
    const pending = this.pushed ? changedKeys(this.pushed, local) : [];
    // An older build's write is not an edit to a setting it cannot see: keep
    // ours, and send it back up.
    if (roomLanguagesDropped(this.storage, churchId, remote) && !pending.includes("roomLanguages")) {
      pending.push("roomLanguages");
    }
    applyConfig(this.storage, remote);
    // What the ROW says, read through this build's list of synced keys.
    this.pushed = confirmedConfig(remote);
    // A dropped value stays recorded as this church's until it is back in the
    // row, so closing the laptop before the write lands does not lose it.
    if (!pending.includes("roomLanguages")) noteRoomLanguages(this.storage, churchId, this.pushed);
    for (const key of pending) {
      const value = local[key];
      if (value === undefined) this.storage.removeItem(key);
      else this.storage.setItem(key, value);
    }
    if (!configsEqual(this.pushed, snapshotConfig(this.storage))) this.scheduleSync();
    this.onRemoteApplied?.();
  }

  /// Note that settings may have changed. Cheap and safe to call on every store
  /// update: the write is debounced, and skipped entirely when nothing the
  /// church cares about actually moved.
  scheduleSync(): void {
    if (this.state.kind !== "signed-in") return;
    if (this.pushTimer !== null) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.push();
    }, PUSH_DEBOUNCE_MS);
  }

  private push(): void {
    this.pushChain = this.pushChain.then(() => this.write()).catch(() => {});
  }

  /// Write this browser's setup to the church's row — but only over the version
  /// it last read. A row another laptop has changed since is not overwritten:
  /// the write lands on zero rows, this browser pulls theirs, folds its own
  /// pending edits over the top (takeRemote) and writes again. Without the
  /// condition, two open consoles reverted each other's changes on every push
  /// and the migration's `updated_at` was never read by anyone.
  private async write(): Promise<void> {
    if (this.state.kind !== "signed-in" || !this.client) return;
    const config = snapshotConfig(this.storage);
    if (this.pushed && configsEqual(this.pushed, config)) return;
    const church = this.state.church;
    let landed: string | null = null;
    if (this.seenAt !== null) {
      const { data, error } = await this.client
        .from("console_config")
        .update({ config })
        .eq("church_id", church.id)
        .eq("updated_at", this.seenAt)
        .select("updated_at")
        .maybeSingle();
      if (error) return;
      landed = stampOf(data);
    } else {
      const { data, error } = await this.client
        .from("console_config")
        .insert({ church_id: church.id, config })
        .select("updated_at")
        .maybeSingle();
      // 23505 is unique_violation: another laptop seeded the row first. Every
      // other error is a failed write, left for the next debounce to retry.
      if (error && error.code !== "23505") return;
      landed = stampOf(data);
      // Lost the seeding race. This browser believed it was the seed, so its
      // whole setup is what it has to say — every local key counts as pending
      // over the row it is about to pull, exactly as the old unconditional
      // upsert would have made it. Without this, `pushed` is null, nothing is
      // pending, and the other laptop's defaults replace a configured desk.
      if (landed === null) this.pushed = {};
    }
    if (landed !== null) {
      this.pushed = config;
      noteRoomLanguages(this.storage, church.id, config);
      this.seenAt = landed;
      return;
    }
    if (this.state.kind !== "signed-in") return;
    await this.pull(this.state.church);
  }

  /// The church's sealed key blob; null when it has never turned this on; and
  /// undefined when the row could not be read at all. The last two are kept
  /// apart on purpose: "no backup" is a fact the caller acts on (it offers to
  /// make one), while "could not ask" must change nothing — a console that
  /// mistook a flaky connection for an empty row would seal a fresh backup over
  /// the church's real one. Either way the console keeps working on the keys
  /// already in this browser; this is never an error in front of a service.
  async pullSealedKeys(): Promise<string | null | undefined> {
    if (this.state.kind !== "signed-in" || !this.client) return undefined;
    const { data, error } = await this.client
      .from("console_keys")
      .select("sealed")
      .eq("church_id", this.state.church.id)
      .maybeSingle();
    if (error) return undefined;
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

  /// Hand a batch of event-log lines to the organization's account. Called by
  /// the outbox (lib/eventOutbox.ts), which owns when and how often.
  ///
  /// `retry` is the answer to everything that might be different later —
  /// offline, timed out, signed out, signed in to another organization, a
  /// database that does not have the function yet. `drop` is only for a batch
  /// the server will refuse every time: the day's limit, or a line it cannot
  /// parse (a 22xxx data error), which would otherwise hold up every line
  /// queued behind it.
  async storeEvents(churchId: string, batch: HeldEvent[]): Promise<UploadResult> {
    if (!this.client || this.state.kind !== "signed-in" || this.state.church.id !== churchId) {
      return "retry";
    }
    const entries = batch.map((e) => ({
      id: e.id,
      session_id: e.sessionId,
      at: new Date(e.atMs).toISOString(),
      seq: e.seq,
      kind: e.kind,
      message: e.message,
    }));
    try {
      const client = this.client;
      const answer = await this.bounded((signal) =>
        client.rpc("log_console_events", { church: churchId, entries }).abortSignal(signal),
      );
      if (answer === TIMED_OUT) return "retry";
      const { data, error } = answer as { data: unknown; error: { code?: string } | null };
      if (error) return typeof error.code === "string" && error.code.startsWith("22") ? "drop" : "retry";
      if (data === "stored") return "stored";
      if (data === "limit") return "drop";
      return "retry";
    } catch {
      return "retry";
    }
  }

  /// The organization's most recent sessions, newest first; null when they
  /// could not be read (which the screen says, rather than showing "none").
  async pastSessions(): Promise<PastSession[] | null> {
    if (!this.client || this.state.kind !== "signed-in") return null;
    try {
      const client = this.client;
      const churchId = this.state.church.id;
      const answer = await this.bounded((signal) =>
        client
          .from("console_sessions")
          .select("session_id, started_at, ended_at, lines, errors")
          .eq("church_id", churchId)
          .order("started_at", { ascending: false })
          .limit(PAST_SESSIONS_SHOWN)
          .abortSignal(signal),
      );
      if (answer === TIMED_OUT) return null;
      const { data, error } = answer as { data: unknown; error: unknown };
      if (error || !Array.isArray(data)) return null;
      const sessions: PastSession[] = [];
      for (const row of data as Record<string, unknown>[]) {
        const startedAtMs = Date.parse(String(row["started_at"]));
        const endedAtMs = Date.parse(String(row["ended_at"]));
        if (typeof row["session_id"] !== "string" || Number.isNaN(startedAtMs) || Number.isNaN(endedAtMs)) continue;
        sessions.push({
          id: row["session_id"],
          startedAtMs,
          endedAtMs,
          lines: typeof row["lines"] === "number" ? row["lines"] : 0,
          errors: typeof row["errors"] === "number" ? row["errors"] : 0,
        });
      }
      return sessions;
    } catch {
      return null;
    }
  }

  /// The stored lines of one session, oldest first; null when unreadable.
  ///
  /// Read a page at a time, because the server hands back at most 1,000 rows
  /// to a request and a session's last lines are the ones that explain it: a
  /// single read of a long session returned its beginning and silently left
  /// off the stall and the ending. `truncated` says when even
  /// PAST_LINES_SHOWN was not all of it, so the screen can.
  async sessionLines(sessionId: string): Promise<{ lines: PastLine[]; truncated: boolean } | null> {
    if (!this.client || this.state.kind !== "signed-in") return null;
    const client = this.client;
    const churchId = this.state.church.id;
    const lines: PastLine[] = [];
    try {
      for (let from = 0; from < PAST_LINES_SHOWN; from += PAST_LINES_PAGE) {
        const answer = await this.bounded((signal) =>
          client
            .from("console_events")
            .select("at, kind, message")
            .eq("church_id", churchId)
            .eq("session_id", sessionId)
            .order("at", { ascending: true })
            .order("seq", { ascending: true })
            // The id last: two lines with one time and one seq (two tabs)
            // must still fall on exactly one page.
            .order("id", { ascending: true })
            .range(from, from + PAST_LINES_PAGE - 1)
            .abortSignal(signal),
        );
        if (answer === TIMED_OUT) return null;
        const { data, error } = answer as { data: unknown; error: unknown };
        if (error || !Array.isArray(data)) return null;
        for (const row of data as Record<string, unknown>[]) {
          const atMs = Date.parse(String(row["at"]));
          const kind = row["kind"];
          if (Number.isNaN(atMs) || typeof row["message"] !== "string") continue;
          if (kind !== "state" && kind !== "error" && kind !== "device") continue;
          lines.push({ atMs, kind, message: row["message"] });
        }
        if (data.length < PAST_LINES_PAGE) return { lines, truncated: false };
      }
      // Every page came back full. Whether that was all of it is a question
      // for the server, not an assumption: a session of exactly this many
      // lines is complete, and must not be told it has more.
      const more = await this.bounded((signal) =>
        client
          .from("console_events")
          .select("id")
          .eq("church_id", churchId)
          .eq("session_id", sessionId)
          .order("at", { ascending: true })
          .order("seq", { ascending: true })
          .order("id", { ascending: true })
          .range(PAST_LINES_SHOWN, PAST_LINES_SHOWN)
          .abortSignal(signal),
      );
      if (more === TIMED_OUT) return null;
      const probe = more as { data: unknown; error: unknown };
      if (probe.error || !Array.isArray(probe.data)) return null;
      return { lines, truncated: probe.data.length > 0 };
    } catch {
      return null;
    }
  }

  /// Whether this organization shares its transcripts: the id of the consent
  /// in force, null for off, undefined when it could not be read — signed out,
  /// offline, or a database without the sharing migration. Undefined is never
  /// treated as a yes.
  async transcriptSharing(): Promise<string | null | undefined> {
    return this.sharingRpc("transcript_sharing", {});
  }

  /// Turn sharing on or off. Off deletes, on the server, everything shared.
  async setTranscriptSharing(on: boolean): Promise<string | null | undefined> {
    return this.sharingRpc("set_transcript_sharing", { share: on, wording: SHARING_WORDING });
  }

  private async sharingRpc(name: string, args: Record<string, unknown>): Promise<string | null | undefined> {
    if (!this.client || this.state.kind !== "signed-in") return undefined;
    const client = this.client;
    const church = this.state.church.id;
    try {
      const answer = await this.bounded((signal) => client.rpc(name, { church, ...args }).abortSignal(signal));
      if (answer === TIMED_OUT) return undefined;
      const { data, error } = answer as { data: unknown; error: unknown };
      if (error) return undefined;
      return typeof data === "string" ? data : data === null ? null : undefined;
    } catch {
      return undefined;
    }
  }

  async shareTranscript(
    churchId: string,
    consent: string,
    session: string,
    lines: TranscriptLine[],
  ): Promise<ShareResult> {
    if (!this.client || this.state.kind !== "signed-in" || this.state.church.id !== churchId) return "later";
    const client = this.client;
    const entries = lines.map((line) => ({
      id: line.id,
      language: line.language,
      role: line.role,
      at: new Date(line.atMs).toISOString(),
      seq: line.seq,
      model: line.model,
      // Postgres stores neither a NUL nor half of a surrogate pair.
      text: line.text.replace(/\u0000/g, "").replace(/[\uD800-\uDFFF]/gu, "\uFFFD"),
    }));
    try {
      const answer = await this.bounded((signal) =>
        client.rpc("share_transcript_lines", { church: churchId, consent, session, entries }).abortSignal(signal),
      );
      if (answer === TIMED_OUT) return "later";
      const { data, error } = answer as { data: unknown; error: { code?: string } | null };
      // 22xxx is a complaint about the data itself, the same every time.
      if (error) return typeof error.code === "string" && error.code.startsWith("22") ? "refused" : "later";
      if (data === "deleted") return "refused";
      return data === "stored" || data === "off" ? data : "later";
    } catch {
      return "later";
    }
  }

  /// False when the shared copy may still be there.
  async deleteSharedSession(churchId: string, session: string): Promise<boolean> {
    if (!this.client || this.state.kind !== "signed-in" || this.state.church.id !== churchId) return false;
    const client = this.client;
    try {
      const answer = await this.bounded((signal) =>
        client.rpc("delete_shared_session", { church: churchId, session }).abortSignal(signal),
      );
      return answer !== TIMED_OUT && !(answer as { error: unknown }).error;
    } catch {
      return false;
    }
  }

  /// Run one event-log request with a deadline that ENDS it. withinMs alone
  /// stops waiting but leaves the request open, and the outbox's next attempt
  /// would then stack a second one on a connection that is already hung.
  private async bounded<T>(request: (signal: AbortSignal) => PromiseLike<T>): Promise<T | typeof TIMED_OUT> {
    const controller = new AbortController();
    const answer = await withinMs(request(controller.signal), EVENTS_TIMEOUT_MS, TIMED_OUT);
    if (answer === TIMED_OUT) controller.abort();
    return answer;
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

/// How long the gate waits on the church lookup before giving the operator the
/// console anyway. Generous for a working connection, short against a service.
const LOOKUP_TIMEOUT_MS = 8000;

/// How long an event-log write or read may take before it is given up on. A
/// write is retried by the outbox; a read says it could not be done.
const EVENTS_TIMEOUT_MS = 15_000;
/// Which wording of the sharing switch (Settings → Transcripts) an operator
/// agreed to; stored with the consent. When what is shared, why, who reads it
/// or how long it is kept changes, raise it AND withdraw every consent given
/// for the old wording (DEPLOY.md, "Shared transcripts"): a yes to one promise
/// is not a yes to another.
export const SHARING_WORDING = 1;
/// How many past sessions the Live screen lists, and how many lines of one it
/// will read: a page is PostgREST's own row ceiling, and the most is what an
/// organization can store in a day. A service writes a few hundred.
const PAST_SESSIONS_SHOWN = 12;
export const PAST_LINES_PAGE = 1000;
export const PAST_LINES_SHOWN = 5000;

const TIMED_OUT = Symbol("timed out");

function stampOf(data: unknown): string | null {
  const stamp = (data as { updated_at?: unknown } | null)?.updated_at;
  return typeof stamp === "string" ? stamp : null;
}

/// Whether the page was opened from a password-recovery email. The implicit
/// flow puts the tokens and `type=recovery` in the fragment; nothing else the
/// console does puts a fragment there at all.
function recoveryLinkInUrl(): boolean {
  if (typeof location === "undefined") return false;
  return /(^#|&)type=recovery(&|$)/.test(location.hash);
}
