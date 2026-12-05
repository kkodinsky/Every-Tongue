import {
  isReady,
  remainingStamps,
  requiredProgress,
  setupSteps,
  type SetupStep,
} from "../../lib/setup";
import { describePlan, type BillingProduct } from "../../lib/billing";
import { billingEnabled, CONTACT_EMAIL } from "../../lib/site";
import { el } from "../dom";
import type { AppStore } from "../store";
import { VuMeter } from "../vuMeter";
import type { Screen } from "./screen";

/// The console explaining itself to someone who has never run a service on it.
///
/// This is the screen a church in another country opens first, with nobody in
/// the room who has seen the product before. It is deliberately not a wizard:
/// PRODUCT.md's operator is an AV professional and "density is respect", so
/// this is the machine's own status list — every step in signal order, each
/// saying what is true right now — not a sequence of pages that hides the
/// instrument until the end.
///
/// It wears the Live rail's anatomy on purpose, because it IS the same machine:
/// a status band with a tally lamp and a readout that lights when the console
/// is ready, then the signal path as tiles. An earlier version borrowed the
/// silkscreen stamps but laid the content out as paragraphs, and it read as a
/// document about the console rather than the console itself.
///
/// Two of the steps prove themselves rather than asking to be believed: sound
/// in completes when the meter actually sees the desk send, sound out when the
/// test tone comes back. That is the same standard the Live screen holds
/// itself to — answer "is it working?" without being asked.
export class SetupScreen implements Screen {
  private readonly meter = new VuMeter();
  private root!: HTMLElement;
  private band!: HTMLElement;
  private bandTally!: HTMLElement;
  private bandCount!: HTMLElement;
  private bandNote!: HTMLElement;
  private goLiveButton!: HTMLButtonElement;
  private canvas!: HTMLCanvasElement;
  private stepList!: HTMLElement;

  private churchSection!: HTMLElement;
  private churchName!: HTMLElement;
  private churchSub!: HTMLElement;
  private planLine!: HTMLElement;
  private planActions!: HTMLElement;
  private planChooser!: HTMLElement;
  private choosePlanButton!: HTMLButtonElement;
  private manageBillingButton!: HTMLButtonElement;
  private buyHoursButton!: HTMLButtonElement;
  private choosing = false;
  private subscriptionChoices: HTMLElement[] = [];
  private passLanguages!: HTMLSelectElement;
  private passPrice!: HTMLElement;
  private passNote!: HTMLElement;
  private billingBusy = false;
  private signOutButton!: HTMLButtonElement;
  private churchNameForm!: HTMLElement;
  private churchNameInput!: HTMLInputElement;
  private saveNameButton!: HTMLButtonElement;
  private cancelRenameButton!: HTMLButtonElement;
  private renameButton!: HTMLButtonElement;
  /// Screen state, not account state: whether the operator has opened the name
  /// field on a church that already has one.
  private renaming = false;
  /// Why the last rename was refused, shown while the field is still open.
  private renameError: string | null = null;

  private readonly rows = new Map<
    string,
    {
      row: HTMLElement;
      value: HTMLElement;
      state: HTMLElement;
      fix: HTMLElement;
      fixText: HTMLElement;
      act: HTMLButtonElement;
      proof: HTMLElement;
    }
  >();

  constructor(private readonly store: AppStore) {}

  mount(root: HTMLElement): void {
    this.root = root;

    // MARK: Status band — the same commanding field the Live screen opens with.

    this.bandTally = el("div", { class: "tally idle" }, ["SETUP"]);
    this.bandCount = el("div", { class: "setup-count mono" }, ["0/0"]);
    this.bandNote = el("div", { class: "setup-band-note" });
    // Deliberately NOT `.transport`. That treatment is the armed switch that
    // starts or ends a service, and this only changes screens — dressing a
    // navigation control as the thing that puts a church on air teaches the
    // wrong vocabulary on the screen a stranger reads first.
    this.goLiveButton = el("button", { onclick: () => this.store.navigate("live") }, [
      "Go to Live",
    ]);
    this.band = el("div", { class: "statusband setup-band state-idle" }, [
      this.bandTally,
      this.bandCount,
      this.bandNote,
      el("div", { class: "band-transport" }, [this.goLiveButton]),
    ]);

    // MARK: Church

    // Signing in and creating an account live at the door (gateScreen), not
    // here: identity is settled before the console opens, so this panel only
    // ever reports who the desk belongs to and lets them correct the name.
    this.churchNameInput = el("input", {
      type: "text",
      placeholder: "e.g. Northwind Summit, or Grace Church",
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key === "Enter") void this.submitChurchName();
      },
    });
    this.saveNameButton = el("button", { onclick: () => void this.submitChurchName() }, [
      "Create organization",
    ]);
    this.cancelRenameButton = el(
      "button",
      { class: "subtle", onclick: () => this.setRenaming(false) },
      ["Cancel"],
    );
    this.churchNameForm = el("div", { class: "church-form" }, [
      el("div", { class: "field" }, [el("label", {}, ["Organization name"]), this.churchNameInput]),
      el("div", { class: "row" }, [this.saveNameButton, this.cancelRenameButton]),
    ]);

    // The nameplate: whose desk this is, read the way the Live rail reads a
    // feed — the name in ink, the account under it in dim mono.
    this.churchName = el("div", { class: "church-name" });
    this.churchSub = el("div", { class: "church-sub mono" });
    this.renameButton = el("button", { class: "subtle", onclick: () => this.setRenaming(true) }, [
      "Rename",
    ]);
    this.signOutButton = el(
      "button",
      { class: "subtle", onclick: () => void this.store.account.signOut() },
      ["Sign out"],
    );

    // The plan: what this organization has paid for, in one line, and the way
    // to pay or change it. Payment itself happens on Stripe's pages; nothing
    // here grants anything (api/stripe-webhook.ts does, once Stripe says so).
    this.planLine = el("div", { class: "church-plan" });
    this.choosePlanButton = el("button", { class: "subtle", onclick: () => this.setChoosing(!this.choosing) }, [
      "Choose a plan",
    ]);
    this.manageBillingButton = el("button", { class: "subtle", onclick: () => void this.goToBilling({ action: "portal" }) }, [
      "Manage billing",
    ]);
    this.buyHoursButton = el(
      "button",
      { class: "subtle", onclick: () => void this.goToBilling({ action: "checkout", product: "hours" }) },
      ["Add 10 language-hours · $50"],
    );
    this.planActions = el("div", { class: "row church-actions" }, [
      this.choosePlanButton,
      this.buyHoursButton,
      this.manageBillingButton,
    ]);
    const choice = (product: BillingProduct, title: string, price: string, note: string) =>
      el("button", { class: "plan-choice", onclick: () => void this.goToBilling({ action: "checkout", product }) }, [
        el("span", { class: "plan-choice-title" }, [title]),
        el("span", { class: "plan-choice-price mono" }, [price]),
        el("span", { class: "plan-choice-note" }, [note]),
      ]);
    this.subscriptionChoices = [
      choice("byok", "Self-serve", "$29 / month", "Your own Google key. Phone rooms, remote, sync."),
      choice("managed", "Managed", "$149 / month", "No key: 50 language-hours a month on our account."),
    ];
    // The Event Pass is priced by how many languages the event needs: two
    // included, $79 for each one beyond. Chosen here, so the price on the card
    // is the price on Stripe's page.
    this.passLanguages = el(
      "select",
      { "aria-label": "Languages for the event", onchange: () => this.updatePassPrice() },
      [2, 3, 4, 5, 6, 7, 8].map((n) => el("option", { value: String(n) }, [`${n} languages`])),
    ) as HTMLSelectElement;
    this.passPrice = el("span", { class: "plan-choice-price mono" });
    this.passNote = el("span", { class: "plan-choice-note" });
    const passCard = el("div", { class: "plan-choice" }, [
      el("span", { class: "plan-choice-title" }, ["Event Pass"]),
      this.passPrice,
      this.passNote,
      el("div", { class: "row" }, [
        this.passLanguages,
        el(
          "button",
          {
            onclick: () =>
              void this.goToBilling({ action: "checkout", product: "pass", languages: Number(this.passLanguages.value) }),
          },
          ["Buy"],
        ),
      ]),
    ]);
    this.updatePassPrice();
    this.planChooser = el("div", { class: "plan-chooser" }, [...this.subscriptionChoices, passCard]);

    this.churchSection = el("div", { class: "chassis-section" }, [
      el("span", { class: "silkscreen" }, ["Organization"]),
      el("div", { class: "church-plate" }, [
        el("div", {}, [this.churchName, this.churchSub]),
        el("div", { class: "row church-actions" }, [this.renameButton, this.signOutButton]),
      ]),
      this.churchNameForm,
      el("div", { class: "church-plate church-billing" }, [this.planLine, this.planActions]),
      this.planChooser,
    ]);

    // MARK: Steps + meter

    this.stepList = el(
      "div",
      { class: "setup-list" },
      setupSteps(this.store.setupSnapshot).map((step) => this.buildRow(step)),
    );
    this.canvas = el("canvas", { class: "vu", width: 600, height: 44 });
    this.meter.onLevel = (dbfs) => this.store.noteInputLevel(dbfs);

    this.root.replaceChildren(
      this.band,
      el("div", { class: "chassis setup-chassis" }, [
        this.churchSection,
        el("div", { class: "chassis-section" }, [
          el("span", { class: "silkscreen" }, ["Signal path"]),
          this.stepList,
        ]),
        el("div", { class: "chassis-section" }, [
          el("span", { class: "silkscreen" }, ["Input level"]),
          el("div", { class: "well meter-well" }, [this.canvas]),
          el("div", { class: "row" }, [
            el("button", { class: "subtle", onclick: () => void this.store.loadDevices() }, [
              "↻ Refresh devices",
            ]),
            el("button", { class: "subtle", onclick: () => this.store.navigate("settings") }, [
              "Open Settings",
            ]),
            // The walkthrough is a person's first hour; this list is every
            // Sunday after. Keeping the door back open matters because the
            // next volunteer is not the one who was walked through it.
            el("button", { class: "subtle", onclick: () => this.store.tour?.start() }, [
              "Walk me through setup",
            ]),
          ]),
        ]),
      ]),
    );

    this.update();
  }

  /// One step, built like a Live feed tile: the stamp above, the value in ink,
  /// the state as a lit dot and a word — and an instruction line that exists
  /// only while something is actually wrong.
  private buildRow(step: SetupStep): HTMLElement {
    const value = el("div", { class: "feed-name" });
    const state = el("div", { class: "feed-state" }, [el("span", { class: "dot" }), el("span", {})]);
    // The fix carries its own control (lib/setup SetupAction): the step that
    // needs a hand is satisfied where it is named, not on another screen.
    const fixText = el("span", {});
    const act = el("button", { class: "setup-act" }, [""]);
    const fix = el("div", { class: "setup-fix" }, [fixText, act]);
    const proof = el("div", { class: "setup-proof" });
    const row = el("div", { class: "feed-row setup-row" }, [
      el("div", { class: "feed-head" }, [value, el("div", { class: "feed-chan" }, [step.stamp])]),
      el("div", { class: "feed-foot" }, [state]),
      proof,
      fix,
    ]);
    this.rows.set(step.id, { row, value, state, fix, fixText, act, proof });
    return row;
  }

  /// Open or close the name field on a church that already has a name. Seeded
  /// with the current name so a correction is an edit, not a retype.
  private setRenaming(renaming: boolean): void {
    this.renaming = renaming;
    this.renameError = null;
    const state = this.store.account.state;
    if (renaming && state.kind === "signed-in") this.churchNameInput.value = state.church.name;
    this.updateChurch();
    if (renaming) this.churchNameInput.focus();
  }

  /// Correct the church's name in place.
  private async submitChurchName(): Promise<void> {
    const name = this.churchNameInput.value.trim();
    if (!name) return;
    this.saveNameButton.disabled = true;
    try {
      const refused = await this.store.account.renameChurch(name);
      this.renameError = refused;
      if (refused === null) {
        this.renaming = false;
      } else {
        // Said in place (updateChurch), with the field still open to try again.
        this.store.errorLog.record(Date.now(), "error", `organization name not saved: ${refused}`);
      }
      this.updateChurch();
    } finally {
      this.saveNameButton.disabled = false;
    }
  }

  /// The nameplate: whose desk this is. The gate has already settled identity,
  /// so the only states that reach here are signed in — or an operator who
  /// chose the local path, for whom this panel says exactly that.
  private updateChurch(): void {
    const state = this.store.account.state;
    this.churchSection.style.display = state.kind === "unconfigured" ? "none" : "";
    if (state.kind === "unconfigured") return;

    const signedIn = state.kind === "signed-in";
    this.churchNameForm.style.display = signedIn && this.renaming ? "" : "none";
    this.renameButton.style.display = signedIn && !this.renaming ? "" : "none";
    this.cancelRenameButton.style.display = signedIn && this.renaming ? "" : "none";
    this.signOutButton.style.display = signedIn ? "" : "none";
    this.saveNameButton.textContent = "Save name";

    this.churchName.textContent = signedIn ? state.church.name : "No organization signed in";
    this.churchName.classList.toggle("dim", !signedIn);
    this.churchSub.textContent = !signedIn
      ? "Settings are saved in this browser only · reload to sign in"
      : this.renaming && this.renameError
        ? `Not saved: ${this.renameError}`
        : state.email;
    // Not during a session: signing out takes included time and room hosting
    // away from feeds that are on air, at their next reconnect.
    this.signOutButton.disabled = this.store.sessionOpen;
    this.signOutButton.title = this.store.sessionOpen ? "End the session to sign out" : "";

    // Billing off (the default): nothing to buy, no chooser. An organization
    // that already has a Stripe customer keeps "Manage billing", so a
    // subscription from before the switch can still be seen and cancelled.
    const billing = signedIn ? state.church.billing : undefined;
    const view = billing
      ? billingEnabled()
        ? describePlan(billing)
        : billing.hasCustomer
          ? {
              // Still billed (a subscription from before the switch): say so,
              // never "free". Otherwise only the way to the portal.
              line:
                billing.plan !== null && billing.plan !== "comp" && ["active", "trialing", "past_due"].includes(billing.status ?? "")
                  ? "Your earlier subscription is still active · Manage billing to change or cancel it"
                  : "Free to use here · any earlier subscription is under Manage billing",
              warn: false,
              canSubscribe: false,
              canBuyOnce: false,
              canManage: true,
            }
          : null
      : null;
    this.planLine.parentElement!.style.display = view ? "" : "none";
    if (!view) {
      this.planChooser.style.display = "none";
      return;
    }
    if (!this.billingBusy) this.planLine.textContent = view.line;
    this.planLine.classList.toggle("warn", view.warn);
    // Subscribed: the chooser still sells an Event Pass (a bigger event than
    // the plan covers), just not a second subscription.
    this.choosePlanButton.style.display = view.canBuyOnce ? "" : "none";
    this.choosePlanButton.textContent = this.choosing ? "Close" : view.canSubscribe ? "Choose a plan" : "Event Pass";
    this.manageBillingButton.style.display = view.canManage ? "" : "none";
    this.buyHoursButton.style.display = view.canBuyOnce ? "" : "none";
    for (const card of this.subscriptionChoices) card.style.display = view.canSubscribe ? "" : "none";
    // Not during a session, like Sign out above: paying happens on Stripe's
    // pages, which takes this tab — and with it every feed, phone and the
    // remote — away from a service that is still running.
    const open = this.store.sessionOpen;
    for (const button of [this.choosePlanButton, this.manageBillingButton, this.buyHoursButton]) {
      button.disabled = open;
      button.title = open ? "End the session to open billing" : "";
    }
    this.planChooser.style.display = view.canBuyOnce && this.choosing && !open ? "" : "none";
  }

  private updatePassPrice(): void {
    const n = Number(this.passLanguages.value) || 2;
    this.passPrice.textContent = `$${349 + 79 * (n - 2)} once`;
    this.passNote.textContent = `One event: 8 hours in each of ${n} languages, phones for 30 days.`;
  }

  private setChoosing(choosing: boolean): void {
    this.choosing = choosing;
    this.updateChurch();
  }

  /// Off to Stripe. The page is left, so there is nothing to undo on success;
  /// a refusal is said on the plan line in words, and the line comes back on
  /// the next update.
  private async goToBilling(
    request: { action: "checkout"; product: BillingProduct; languages?: number } | { action: "portal" },
  ): Promise<void> {
    if (this.billingBusy || this.store.sessionOpen) return;
    this.billingBusy = true;
    this.planLine.textContent = "Opening Stripe…";
    const result = await this.store.account.billingPage(request);
    if ("url" in result) {
      // If the browser keeps the page after all (a "Leave site?" the operator
      // answered Stay to), the line and the buttons must come back.
      window.setTimeout(() => {
        this.billingBusy = false;
        this.updateChurch();
      }, 4000);
      window.location.assign(result.url);
      return;
    }
    this.billingBusy = false;
    const messages: Record<string, string> = {
      already_subscribed:
        `This organization already has a plan. To switch plans mid-month, write to ${CONTACT_EMAIL}; to stop, use Manage billing.`,
      complimentary: "This organization's plan is complimentary — nothing to buy.",
      not_signed_in: "Signed out — sign in again to choose a plan.",
      not_configured: "Billing is not set up on this deployment yet.",
      no_customer: "No billing account yet — choose a plan first.",
      offline: "Could not reach the server — check the connection and try again.",
    };
    this.planLine.textContent = messages[result.error] ?? "Stripe did not answer — try again in a minute.";
    this.planLine.classList.add("warn");
  }

  update(): void {
    this.updateChurch();

    const steps = setupSteps(this.store.setupSnapshot);
    for (const step of steps) {
      const row = this.rows.get(step.id);
      if (!row) continue;
      // ok / warn map onto the Live rail's own tile states, so a step reads the
      // same way a running feed does.
      row.row.className = `feed-row setup-row ${step.state === "done" ? "ok" : step.state === "todo" ? "warn" : ""}`;
      row.value.textContent = step.value;
      row.state.lastElementChild!.textContent =
        step.state === "done" ? "SET" : step.state === "todo" ? "NEEDED" : "OPTIONAL";
      row.fixText.textContent = step.fix ?? "";
      row.fix.style.display = step.fix ? "" : "none";
      row.proof.textContent = step.proof ?? "";
      row.proof.style.display = step.proof ? "" : "none";
      const action = step.action;
      row.act.style.display = action ? "" : "none";
      if (action === "test-output") {
        const running = this.store.audioTestRunning;
        row.act.textContent = running ? "Sending…" : "Send test tone";
        // Never while live: the beep goes down the channels the room is
        // listening on. The store refuses too; this says so before the press.
        row.act.disabled = running || this.store.sessionOpen;
        row.act.onclick = () => void this.store.testAudioOutput();
      } else if (action === "refresh-devices") {
        row.act.textContent = "Refresh devices";
        row.act.disabled = false;
        row.act.onclick = () => void this.store.loadDevices();
      }
    }

    const { done, total } = requiredProgress(steps);
    const ready = isReady(steps);
    this.bandCount.textContent = `${done}/${total}`;
    this.bandTally.className = `tally ${ready ? "live" : "idle"}`;
    this.bandTally.textContent = ready ? "READY" : "SETUP";
    this.band.className = `statusband setup-band${ready ? "" : " state-idle"}`;
    this.bandNote.textContent = ready
      ? "ready to go live"
      : `still needed · ${remainingStamps(steps).join(" · ")}`;
    this.goLiveButton.style.display = ready ? "" : "none";

    // The meter follows whatever capture is running — the idle preview before a
    // service, the live capture during one.
    const stream = this.store.inputStream;
    if (stream) this.meter.attach(stream, this.canvas);
    else this.meter.idle(this.canvas);
    this.meter.setFloor(this.store.settings.inputFloorDb);
  }

  unmount(): void {
    this.meter.onLevel = null;
    this.meter.detach();
    this.rows.clear();
    this.root.replaceChildren();
  }
}
