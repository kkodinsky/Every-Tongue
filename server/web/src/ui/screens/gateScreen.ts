import { el } from "../dom";
import type { AppStore } from "../store";

/// The door. Sign in, create an account, or name a church — whichever of those
/// the operator's situation calls for — shown instead of the console until
/// identity is settled.
///
/// It is a door, not a wall. A church that is already running keeps a way past
/// it, because nothing about carrying a service technically requires an
/// account: every church brings its own API key, and a console with its
/// settings and key on disk can work when our servers cannot. Making the login
/// unconditional would add a Sunday-morning failure mode — expired session,
/// Supabase down, church wifi flaky at 10:55 — in exchange for no capability
/// at all. So the account path is the obvious one and the local path is the
/// quiet one, and the operator is never stranded by our infrastructure.
///
/// Skipping is remembered for the session only. A new tab asks again, which is
/// what keeps "sign in" the default rather than a thing an operator escaped
/// once and never saw again.
export class GateScreen {
  private root!: HTMLElement;
  private mounted = false;
  private skipped = false;

  private title!: HTMLElement;
  private blurb!: HTMLElement;
  private error!: HTMLElement;
  private credentials!: HTMLElement;
  private emailInput!: HTMLInputElement;
  private passwordInput!: HTMLInputElement;
  private signInButton!: HTMLButtonElement;
  private signUpButton!: HTMLButtonElement;
  private nameForm!: HTMLElement;
  private nameInput!: HTMLInputElement;
  private nameButton!: HTMLButtonElement;
  private skipRow!: HTMLElement;
  private signOutRow!: HTMLElement;

  constructor(private readonly store: AppStore) {}

  /// Whether the door should be standing in the way right now. Unconfigured
  /// deployments never see it; neither does an operator who has already gone
  /// through, or around.
  get blocks(): boolean {
    if (this.skipped) return false;
    const state = this.store.account.state;
    return state.kind !== "unconfigured" && state.kind !== "signed-in";
  }

  mount(root: HTMLElement): void {
    this.root = root;
    if (this.mounted) {
      root.replaceChildren(this.shell);
      this.update();
      return;
    }
    this.build();
    this.mounted = true;
    root.replaceChildren(this.shell);
    this.update();
  }

  private shell!: HTMLElement;

  private build(): void {
    this.emailInput = el("input", {
      type: "email",
      autocomplete: "username",
      placeholder: "you@church.org",
    });
    this.passwordInput = el("input", {
      type: "password",
      autocomplete: "current-password",
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key === "Enter") void this.run("signIn");
      },
    });
    this.signInButton = el("button", { onclick: () => void this.run("signIn") }, ["Sign in"]);
    this.signUpButton = el("button", { class: "subtle", onclick: () => void this.run("signUp") }, [
      "Create an account",
    ]);
    this.credentials = el("div", {}, [
      el("div", { class: "field" }, [el("label", {}, ["Email"]), this.emailInput]),
      el("div", { class: "field" }, [el("label", {}, ["Password"]), this.passwordInput]),
      el("div", { class: "row" }, [this.signInButton, this.signUpButton]),
    ]);

    this.nameInput = el("input", {
      type: "text",
      placeholder: "e.g. Example Church Kogudus",
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key === "Enter") void this.createChurch();
      },
    });
    this.nameButton = el("button", { onclick: () => void this.createChurch() }, ["Create church"]);
    this.nameForm = el("div", {}, [
      el("div", { class: "field" }, [
        el("label", {}, ["Church name"]),
        this.nameInput,
        el("label", { class: "hint" }, ["What operators see on the console's Setup screen."]),
      ]),
      el("div", { class: "row" }, [this.nameButton]),
    ]);

    this.error = el("div", { class: "gate-error" });
    this.title = el("h1", { class: "gate-title" });
    this.blurb = el("p", { class: "gate-blurb" });

    this.skipRow = el("div", { class: "gate-skip" }, [
      el(
        "button",
        {
          class: "linklike",
          onclick: () => {
            this.skipped = true;
            this.store.emit();
          },
        },
        ["Use this console without an account"],
      ),
      el("span", { class: "gate-skip-note" }, [
        "Settings stay in this browser and follow no one to another laptop.",
      ]),
    ]);

    this.signOutRow = el("div", { class: "row" }, [
      el(
        "button",
        { class: "subtle", onclick: () => void this.store.account.signOut() },
        ["Sign out"],
      ),
    ]);

    this.shell = el("div", { class: "gate" }, [
      el("div", { class: "chassis gate-card" }, [
        el("div", { class: "chassis-section" }, [
          el("span", { class: "silkscreen" }, ["Church Live Translate"]),
          this.title,
          this.blurb,
          this.error,
          this.credentials,
          this.nameForm,
          this.signOutRow,
        ]),
        el("div", { class: "chassis-section gate-foot" }, [this.skipRow]),
      ]),
    ]);
  }

  private async run(action: "signIn" | "signUp"): Promise<void> {
    this.signInButton.disabled = true;
    this.signUpButton.disabled = true;
    try {
      const email = this.emailInput.value.trim();
      const password = this.passwordInput.value;
      if (action === "signIn") await this.store.account.signIn(email, password);
      else await this.store.account.signUp(email, password);
    } finally {
      this.signInButton.disabled = false;
      this.signUpButton.disabled = false;
      // Never leave a password in a field on a booth laptop.
      this.passwordInput.value = "";
    }
  }

  private async createChurch(): Promise<void> {
    const name = this.nameInput.value.trim();
    if (!name) return;
    this.nameButton.disabled = true;
    try {
      await this.store.account.createChurch(name);
    } finally {
      this.nameButton.disabled = false;
    }
  }

  update(): void {
    const state = this.store.account.state;
    const naming = state.kind === "no-church";
    const busy = state.kind === "loading";

    this.credentials.style.display = naming || busy ? "none" : "";
    this.nameForm.style.display = naming ? "" : "none";
    this.signOutRow.style.display = naming ? "" : "none";
    // Nothing to escape to while a request is in flight, and an account that
    // just needs a name is one step from done — offering the local path there
    // would be inviting someone to abandon what they already started.
    this.skipRow.style.display = naming || busy ? "none" : "";

    this.title.textContent = naming
      ? "Name your church"
      : busy
        ? "Working…"
        : "Sign in to your church";
    this.blurb.textContent = naming
      ? "This is the last step. Your current settings become the church's saved setup."
      : busy
        ? ""
        : "Your church's setup follows the account, so any laptop at the desk picks up where the last one left off. Free — your church brings its own API key.";

    this.error.textContent = state.kind === "error" ? state.message : "";
    this.error.style.display = state.kind === "error" ? "" : "none";
  }

  unmount(): void {
    this.root.replaceChildren();
  }
}
