import { billingEnabled, PUBLIC_SITE_HOST } from "../../lib/site";
import { el } from "../dom";
import type { AppStore } from "../store";

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
  children: SVGElement[] = [],
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

/// What the auth service requires (supabase/config.toml,
/// minimum_password_length). Said before the request rather than after it.
const MIN_PASSWORD = 12;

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
  /// A problem with what was typed, said before anything is sent. Supabase's
  /// own answer to an empty form is "Anonymous sign-ins are disabled", which
  /// tells an operator nothing they can act on.
  private formError: string | null = null;
  /// Why the organization could not be created, shown on the naming step.
  private nameError: string | null = null;

  private title!: HTMLElement;
  private blurb!: HTMLElement;
  private error!: HTMLElement;
  private credentials!: HTMLElement;
  private emailInput!: HTMLInputElement;
  private reveal!: HTMLButtonElement;
  private revealLabel!: HTMLSpanElement;
  private passwordInput!: HTMLInputElement;
  private signInButton!: HTMLButtonElement;
  private signUpButton!: HTMLButtonElement;
  private nameForm!: HTMLElement;
  private nameInput!: HTMLInputElement;
  private nameButton!: HTMLButtonElement;
  private signOutRow!: HTMLElement;
  private backRow!: HTMLElement;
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
  /// deployments (no Supabase: a developer's own copy) never see it; everyone
  /// else signs in. Until 2026-11-08 there was a way around — "use this
  /// console without an account" — kept so a church could run a service with
  /// our servers down. Self-serve is a paid plan now, and the account is what
  /// the plan, the trial and included time all hang on, so the door is a wall.
  get blocks(): boolean {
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

  private poster(): HTMLElement {
    const samples = [
      ["en", "English", "One speaker. Every language in the room.", "Live translation for your event."],
      ["es", "Español", "Una voz. Todos los idiomas de la sala.", "Traducción en directo para tu evento."],
      ["et", "Eesti", "Üks kõneleja. Kõik keeled saalis.", "Sinu ürituse reaalajas tõlge."],
    ] as const;
    const headline = el("p", { class: "poster-title" });
    const detail = el("p", { class: "poster-detail" });
    const copy = el("div", { "aria-live": "polite" }, [headline, detail]);
    const choose = (index: number) => {
      const [language, , title, note] = samples[index]!;
      copy.lang = language;
      headline.textContent = title;
      detail.textContent = note;
      buttons.forEach((button, i) => button.setAttribute("aria-pressed", String(index === i)));
    };
    const buttons = samples.map(([lang, label], i) =>
      el("button", { class: "subtle", lang, onclick: () => choose(i) }, [label]),
    );
    choose(0);
    return el("div", { class: "gate-poster" }, [
      el("span", { class: "app-wordmark" }, ["Every Tongue"]),
      copy,
      el("div", { class: "poster-wave", "aria-hidden": "true" }, [GateScreen.posterWave()]),
      el("div", { class: "row", role: "group", "aria-label": "Sample headline language" }, buttons),
    ]);
  }

  private static posterWave(): SVGSVGElement {
    return svgEl("svg", { viewBox: "0 0 720 110", preserveAspectRatio: "none" }, [
      svgEl("path", {
        fill: "none",
        stroke: "rgba(228, 87, 46, 0.12)",
        "stroke-width": "7",
        "stroke-linecap": "round",
        d: "M 0 55 Q 90 18, 180 55 T 360 55 T 540 55 T 720 55",
      }),
      svgEl("path", {
        fill: "none",
        stroke: "rgba(228, 87, 46, 0.28)",
        "stroke-width": "1.6",
        d: "M 0 55 Q 90 18, 180 55 T 360 55 T 540 55 T 720 55",
      }),
      svgEl("path", {
        fill: "none",
        stroke: "rgba(248, 185, 77, 0.18)",
        "stroke-width": "1.2",
        d: "M 0 55 Q 60 88, 120 55 T 240 55 T 360 55 T 480 55 T 600 55 T 720 55",
      }),
      svgEl("path", {
        fill: "none",
        stroke: "rgba(255, 255, 255, 0.08)",
        "stroke-width": "1.1",
        d: "M 0 55 Q 45 33, 90 55 T 180 55 T 270 55 T 360 55 T 450 55 T 540 55 T 630 55 T 720 55",
      }),
    ]);
  }

  private static eyeSvg(open: boolean): SVGSVGElement {
    const attrs = {
      viewBox: "0 0 20 20",
      width: "16",
      height: "16",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.6",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    };
    if (open) {
      return svgEl("svg", attrs, [
        svgEl("path", { d: "M2 10s3.2-5 8-5 8 5 8 5-3.2 5-8 5-8-5-8-5Z" }),
        svgEl("circle", { cx: "10", cy: "10", r: "2.3" }),
      ]);
    }
    return svgEl("svg", attrs, [
      svgEl("path", { d: "M3 3l14 14" }),
      svgEl("path", { d: "M10.7 5.1A8.3 8.3 0 0 1 18 10a12.8 12.8 0 0 1-2.5 3.1" }),
      svgEl("path", { d: "M6.3 6.3A12.4 12.4 0 0 0 2 10s3.2 5 8 5a7.8 7.8 0 0 0 3.7-.9" }),
      svgEl("path", { d: "M8.5 8.5a2.3 2.3 0 0 0 3 3" }),
    ]);
  }

  private build(): void {
    this.emailInput = el("input", {
      type: "email",
      autocomplete: "username",
      placeholder: "you@example.org",
    });
    this.passwordInput = el("input", {
      id: "gate-password",
      type: "password",
      autocomplete: "current-password",
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key === "Enter") void this.run("signIn");
      },
    });
    this.signInButton = el(
      "button",
      { class: "gate-primary", onclick: () => void this.run("signIn") },
      ["Sign in"],
    );
    this.signUpButton = el("button", { class: "subtle", onclick: () => void this.run("signUp") }, [
      "Create an account",
    ]);
    this.revealLabel = el("span", { class: "sr-only" }, ["Show"]);
    this.reveal = el(
      "button",
      {
        type: "button",
        class: "subtle gate-reveal",
        "aria-label": "Show password",
        "aria-pressed": "false",
        onclick: () => this.showPassword(this.passwordInput.type === "password"),
      },
      [GateScreen.eyeSvg(true), this.revealLabel],
    );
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
    this.credentials = el("div", { class: "gate-credentials" }, [
      el("div", { class: "field" }, [el("label", {}, ["Email"]), this.emailInput]),
      el("div", { class: "field" }, [
        el("div", { class: "gate-field-head" }, [
          el("label", { for: "gate-password" }, ["Password"]),
          this.forgotRow,
        ]),
        el("div", { class: "gate-secret" }, [this.passwordInput, this.reveal]),
      ]),
      el("div", { class: "row" }, [this.signInButton, this.signUpButton]),
    ]);

    this.nameInput = el("input", {
      type: "text",
      placeholder: "e.g. Northwind Summit, or Grace Church",
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key === "Enter") void this.createChurch();
      },
    });
    this.nameButton = el(
      "button",
      { class: "gate-primary", onclick: () => void this.createChurch() },
      ["Create organization"],
    );
    this.nameForm = el("div", {}, [
      el("div", { class: "field" }, [
        el("label", {}, ["Organization name"]),
        this.nameInput,
        el("label", { class: "hint" }, ["What operators see on the console's Setup screen."]),
      ]),
      el("div", { class: "row" }, [this.nameButton]),
    ]);

    this.resetEmailInput = el("input", {
      type: "email",
      autocomplete: "username",
      placeholder: "you@example.org",
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key === "Enter") void this.sendReset();
      },
    });
    this.resetButton = el(
      "button",
      { class: "gate-primary", onclick: () => void this.sendReset() },
      ["Send the link"],
    );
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
    this.newPasswordButton = el("button", { class: "gate-primary", onclick: () => void this.setNewPassword() }, [
      "Set password",
    ]);
    this.newPasswordForm = el("div", {}, [
      el("div", { class: "field" }, [
        el("label", {}, ["New password"]),
        this.newPasswordInput,
        el("label", { class: "hint" }, [`At least ${MIN_PASSWORD} characters.`]),
      ]),
      el("div", { class: "row" }, [this.newPasswordButton]),
    ]);

    // The one way out of either "check your email" notice.
    this.backRow = el("div", { class: "row" }, [
      el(
        "button",
        {
          class: "subtle",
          onclick: () => {
            // Or the door reopens on the reset form it was left on.
            this.forgetting = false;
            this.store.account.backToSignIn();
          },
        },
        ["Back to sign in"],
      ),
    ]);

    this.error = el("div", { class: "gate-error", role: "alert" });
    this.title = el("h1", { class: "gate-title" });
    this.blurb = el("p", { class: "gate-blurb" });

    this.signOutRow = el("div", { class: "row" }, [
      el(
        "button",
        { class: "subtle", onclick: () => void this.store.account.signOut() },
        ["Sign out"],
      ),
    ]);

    this.footSection = el("div", { class: "chassis-section gate-foot" }, [
      el("span", { class: "gate-skip-note" }, [
        billingEnabled()
          ? `New organizations get 30 minutes of translation on us to try it. After that, bring your own Google AI key or choose a plan at ${PUBLIC_SITE_HOST}.`
          : "Free to use. Translation runs on your organization's own Google AI key, added in Settings after you sign in.",
      ]),
    ]);

    this.shell = el("div", { class: "gate" }, [
      el("div", { class: "chassis gate-card" }, [
        this.poster(),
        el("div", { class: "gate-fields" }, [
          el("div", { class: "chassis-section" }, [
            this.title,
            this.blurb,
            this.error,
            this.credentials,
            this.resetForm,
            this.newPasswordForm,
            this.nameForm,
            this.backRow,
            this.signOutRow,
          ]),
          this.footSection,
        ]),
      ]),
    ]);
  }

  private showPassword(show: boolean): void {
    this.passwordInput.type = show ? "text" : "password";
    this.revealLabel.textContent = show ? "Hide" : "Show";
    this.reveal.replaceChildren(GateScreen.eyeSvg(!show), this.revealLabel);
    this.reveal.setAttribute("aria-label", show ? "Hide password" : "Show password");
    this.reveal.setAttribute("aria-pressed", String(show));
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
    if (this.newPasswordInput.value.length < MIN_PASSWORD) {
      this.formError = `Choose a password of at least ${MIN_PASSWORD} characters.`;
      this.update();
      this.newPasswordInput.focus();
      return;
    }
    this.formError = null;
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
    const email = this.emailInput.value.trim();
    const password = this.passwordInput.value;
    this.formError = !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      ? action === "signUp"
        ? "To create an account, enter your email and choose a password first."
        : "Enter the email you signed up with."
      : password.length < (action === "signUp" ? MIN_PASSWORD : 1)
        ? action === "signUp"
          ? `Choose a password of at least ${MIN_PASSWORD} characters.`
          : "Enter your password."
        : null;
    if (this.formError) {
      this.update();
      (email ? this.passwordInput : this.emailInput).focus();
      return;
    }
    this.signInButton.disabled = true;
    this.signUpButton.disabled = true;
    try {
      if (action === "signIn") await this.store.account.signIn(email, password);
      else await this.store.account.signUp(email, password);
    } finally {
      this.signInButton.disabled = false;
      this.signUpButton.disabled = false;
      // Never leave a password in a field on a booth laptop.
      this.showPassword(false);
      this.passwordInput.value = "";
    }
  }

  private async createChurch(): Promise<void> {
    const name = this.nameInput.value.trim();
    if (!name) return;
    this.nameButton.disabled = true;
    this.nameError = null;
    try {
      this.nameError = await this.store.account.createChurch(name);
    } finally {
      this.nameButton.disabled = false;
      this.update();
    }
  }

  update(): void {
    const state = this.store.account.state;
    const naming = state.kind === "no-church";
    const busy = state.kind === "loading";
    /// Arrived on a recovery link. Takes over the door completely.
    /// Still owed after a refused password, which leaves the state at
    /// `error`: showing the sign-in form there stranded the operator, since
    /// the held recovery made every later sign-in a no-op.
    const recovering =
      state.kind === "recovering" || (state.kind === "error" && this.store.account.recoveryPending);
    const sent = state.kind === "reset-sent";
    /// Signed up, and the project wants the address confirmed first.
    const confirming = state.kind === "confirm-sent";
    /// Asked for the reset form but nothing has been sent yet.
    const forgetting = this.forgetting && !recovering && !sent && !confirming && !naming;

    const signingIn = !naming && !busy && !recovering && !sent && !confirming && !forgetting;
    if (!signingIn) {
      this.passwordInput.value = "";
      if (this.passwordInput.type === "text") this.showPassword(false);
    }
    this.credentials.style.display = signingIn ? "" : "none";
    this.forgotRow.style.display = signingIn ? "" : "none";
    this.resetForm.style.display = forgetting && !busy ? "" : "none";
    this.newPasswordForm.style.display = recovering ? "" : "none";
    this.nameForm.style.display = naming ? "" : "none";
    this.backRow.style.display = sent || confirming ? "" : "none";
    this.signOutRow.style.display = naming ? "" : "none";
    // The trial note belongs to the sign-in and create step only.
    this.footSection.style.display = signingIn ? "" : "none";

    this.title.textContent = recovering
      ? "Set a new password"
      : sent || confirming
        ? "Check your email"
        : forgetting
          ? "Reset your password"
          : naming
            ? "Name your organization"
            : busy
              ? "Working…"
              : "Sign in to your organization";
    this.blurb.textContent = recovering
      ? `Choose a new password${state.kind === "recovering" ? ` for ${state.email}` : ""}. You will be signed in once it is set.`
      : sent
        ? `If ${state.email} has an account, a link is on its way. It works once, and it expires in an hour.`
        : confirming
          ? `Your account is created. We sent a confirmation link to ${state.email} — open it, then come back here and sign in.`
          : forgetting
          ? "Tell us the address you signed up with."
          : naming
            ? "This is the last step. Your current settings become the organization's saved setup."
            : busy
              ? ""
              : "Your sound desk settings follow you. New here? Enter your email and a password, then choose Create an account.";

    const message =
      (signingIn || recovering) && this.formError
        ? this.formError
        : naming && this.nameError
          ? this.nameError
          : state.kind === "error"
            ? state.message
            : "";
    this.error.textContent = message;
    this.error.style.display = message ? "" : "none";
  }

  unmount(): void {
    this.showPassword(false);
    this.passwordInput.value = "";
    this.newPasswordInput.value = "";
    this.root.replaceChildren();
  }
}
