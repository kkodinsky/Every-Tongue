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
  private forgotRow!: HTMLElement;
  /// The hairline-separated panel the escape hatch sits in. Held so it can be
  /// hidden WITH its contents — an empty panel reads as a broken layout.
  private footSection!: HTMLElement;
  private resetForm!: HTMLElement;
  private resetEmailInput!: HTMLInputElement;
  private resetButton!: HTMLButtonElement;
  private newPasswordForm!: HTMLElement;
  private newPasswordInput!: HTMLInputElement;
  private newPasswordButton!: HTMLButtonElement;
  /// Whether the operator has asked for the reset form. Local, not an account
  /// state: nothing has happened yet, and a reload should land back on sign-in.
  private forgetting = false;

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
      placeholder: "you@example.org",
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
      placeholder: "e.g. Northwind Summit, or Grace Church",
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key === "Enter") void this.createChurch();
      },
    });
    this.nameButton = el("button", { onclick: () => void this.createChurch() }, ["Create organization"]);
    this.nameForm = el("div", {}, [
      el("div", { class: "field" }, [
        el("label", {}, ["Organization name"]),
        this.nameInput,
        el("label", { class: "hint" }, ["What operators see on the console's Setup screen."]),
      ]),
      el("div", { class: "row" }, [this.nameButton]),
    ]);

    this.forgotRow = el("div", { class: "gate-forgot" }, [
      el(
        "button",
        {
          class: "linklike",
          onclick: () => {
            this.forgetting = true;
            // Carried across so nobody types their address twice.
            this.resetEmailInput.value = this.emailInput.value.trim();
            this.store.emit();
            this.resetEmailInput.focus();
          },
        },
        ["Forgot your password?"],
      ),
    ]);

    this.resetEmailInput = el("input", {
      type: "email",
      autocomplete: "username",
      placeholder: "you@example.org",
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key === "Enter") void this.sendReset();
      },
    });
    this.resetButton = el("button", { onclick: () => void this.sendReset() }, ["Send the link"]);
    this.resetForm = el("div", {}, [
      el("div", { class: "field" }, [
        el("label", {}, ["Email"]),
        this.resetEmailInput,
        el("label", { class: "hint" }, [
          "We send a link that lets you set a new password. It works once, and it expires in an hour.",
        ]),
      ]),
      el("div", { class: "row" }, [
        this.resetButton,
        el(
          "button",
          {
            class: "subtle",
            onclick: () => {
              this.forgetting = false;
              this.store.emit();
            },
          },
          ["Back"],
        ),
      ]),
    ]);

    this.newPasswordInput = el("input", {
      type: "password",
      autocomplete: "new-password",
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key === "Enter") void this.setNewPassword();
      },
    });
    this.newPasswordButton = el("button", { onclick: () => void this.setNewPassword() }, [
      "Set password",
    ]);
    this.newPasswordForm = el("div", {}, [
      el("div", { class: "field" }, [
        el("label", {}, ["New password"]),
        this.newPasswordInput,
        el("label", { class: "hint" }, ["At least six characters."]),
      ]),
      el("div", { class: "row" }, [this.newPasswordButton]),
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

    this.footSection = el("div", { class: "chassis-section gate-foot" }, [this.skipRow]);

    this.shell = el("div", { class: "gate" }, [
      el("div", { class: "chassis gate-card" }, [
        el("div", { class: "chassis-section" }, [
          el("span", { class: "silkscreen" }, ["Every Tongue"]),
          this.title,
          this.blurb,
          this.error,
          this.credentials,
          this.forgotRow,
          this.resetForm,
          this.newPasswordForm,
          this.nameForm,
          this.signOutRow,
        ]),
        this.footSection,
      ]),
    ]);
  }

  private async sendReset(): Promise<void> {
    this.resetButton.disabled = true;
    try {
      await this.store.account.sendPasswordReset(this.resetEmailInput.value);
    } finally {
      this.resetButton.disabled = false;
    }
  }

  private async setNewPassword(): Promise<void> {
    this.newPasswordButton.disabled = true;
    try {
      await this.store.account.updatePassword(this.newPasswordInput.value);
    } finally {
      this.newPasswordButton.disabled = false;
      // Never leave a password in a field on a booth laptop.
      this.newPasswordInput.value = "";
    }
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
    /// Arrived on a recovery link. Takes over the door completely.
    const recovering = state.kind === "recovering";
    const sent = state.kind === "reset-sent";
    /// Asked for the reset form but nothing has been sent yet.
    const forgetting = this.forgetting && !recovering && !sent && !naming;

    const signingIn = !naming && !busy && !recovering && !sent && !forgetting;
    this.credentials.style.display = signingIn ? "" : "none";
    this.forgotRow.style.display = signingIn ? "" : "none";
    this.resetForm.style.display = forgetting && !busy ? "" : "none";
    this.newPasswordForm.style.display = recovering ? "" : "none";
    this.nameForm.style.display = naming ? "" : "none";
    this.signOutRow.style.display = naming ? "" : "none";
    // An account that just needs a name is one step from done — offering the
    // local path there would be inviting someone to abandon what they already
    // started.
    //
    // Hidden mid-recovery for a sharper reason: skipping would leave the
    // operator inside the console on a recovery session with their OLD password
    // still in force, which is the half-finished state this flow exists to
    // prevent. The only way out is to set the password.
    //
    // NOT hidden while `loading`. That is the state a configured deployment
    // opens in, and it lasts exactly as long as the account lookup takes —
    // which on a dead church network is forever. The local path exists for
    // that Sunday; a door that hides it until our servers answer is the wall
    // this screen's header comment promises it is not.
    const escapable = !(naming || recovering);
    this.skipRow.style.display = escapable ? "" : "none";
    this.footSection.style.display = escapable ? "" : "none";

    this.title.textContent = recovering
      ? "Set a new password"
      : sent
        ? "Check your email"
        : forgetting
          ? "Reset your password"
          : naming
            ? "Name your organization"
            : busy
              ? "Working…"
              : "Sign in to your organization";
    this.blurb.textContent = recovering
      ? `Choose a new password for ${state.email}. You will be signed in once it is set.`
      : sent
        ? `If ${state.email} has an account, a link is on its way. It works once, and it expires in an hour.`
        : forgetting
          ? "Tell us the address you signed up with."
          : naming
            ? "This is the last step. Your current settings become the organization's saved setup."
            : busy
              ? ""
              : "Your organization's setup follows the account, so any laptop at the desk picks up where the last one left off. Free — you bring your own API key.";

    this.error.textContent = state.kind === "error" ? state.message : "";
    this.error.style.display = state.kind === "error" ? "" : "none";
  }

  unmount(): void {
    this.root.replaceChildren();
  }
}
