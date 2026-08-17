import { remainingSteps, type TourStep } from "../lib/tour";
import { el } from "./dom";
import type { AppStore } from "./store";

/// The walkthrough, running over the real console.
///
/// It dims the screen, cuts a hole around one actual control, and puts a card
/// beside it. The control underneath stays live — the operator sets the thing
/// the step is about, in the place they will set it again next month, rather
/// than in a wizard's copy of it.
///
/// It re-reads its own step list on every render, so a step satisfied while
/// the tour is open (the meter sees signal, the test tone passes) drops out
/// from under it instead of asking again for something already done.
export class Tour {
  private steps: TourStep[] = [];
  private index = 0;
  private running = false;
  private host: HTMLElement | null = null;
  /// Bound once so the same reference can be removed again.
  private readonly reposition = () => this.placeCurrent();
  private repositionQueued = false;

  private scrim!: HTMLElement;
  private ring!: HTMLElement;
  private card!: HTMLElement;
  private title!: HTMLElement;
  private body!: HTMLElement;
  private progress!: HTMLElement;
  private backButton!: HTMLButtonElement;
  private nextButton!: HTMLButtonElement;

  constructor(private readonly store: AppStore) {}

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    this.steps = remainingSteps(this.store.setupSnapshot);
    if (this.steps.length === 0) return;
    this.index = 0;
    this.running = true;
    this.build();
    this.store.emit();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    window.removeEventListener("scroll", this.reposition, { capture: true });
    window.removeEventListener("resize", this.reposition);
    this.host?.remove();
    this.host = null;
    this.store.settings.tourSeen = true;
    this.store.emit();
  }

  private build(): void {
    this.scrim = el("div", { class: "tour-scrim", onclick: () => this.stop() });
    this.ring = el("div", { class: "tour-ring" });
    this.title = el("h2", { class: "tour-title" });
    this.body = el("p", { class: "tour-body" });
    this.progress = el("span", { class: "tour-progress mono" });
    this.backButton = el("button", { class: "subtle", onclick: () => this.go(-1) }, ["Back"]);
    this.nextButton = el("button", { onclick: () => this.go(1) }, ["Next"]);
    this.card = el("div", { class: "tour-card" }, [
      this.title,
      this.body,
      el("div", { class: "tour-foot" }, [
        this.progress,
        el("div", { class: "row tour-actions" }, [
          el("button", { class: "linklike", onclick: () => this.stop() }, ["Skip"]),
          this.backButton,
          this.nextButton,
        ]),
      ]),
    ]);
    this.host = el("div", { class: "tour" }, [this.scrim, this.ring, this.card]);
    document.body.append(this.host);
    // The ring lives in a fixed layer and is positioned from viewport
    // coordinates, so it holds its place on screen while the page scrolls out
    // from under it. Following scroll and resize is what keeps it on the
    // control instead of hovering over whatever slid into that spot.
    // Capture, because the scroll may happen in a container rather than the
    // window, and passive because this only ever reads layout.
    window.addEventListener("scroll", this.reposition, { capture: true, passive: true });
    window.addEventListener("resize", this.reposition, { passive: true });
    this.render();
  }

  private go(delta: number): void {
    // Re-derive first: a step the operator satisfied while it was on screen
    // should not be waiting for them on the way back.
    const step = this.steps[this.index];
    this.steps = remainingSteps(this.store.setupSnapshot);
    const stillThere = step ? this.steps.findIndex((s) => s.id === step.id) : -1;
    const from = stillThere === -1 ? Math.min(this.index, this.steps.length - 1) : stillThere;
    const next = from + delta;
    if (next < 0) return;
    if (next >= this.steps.length) {
      this.stop();
      return;
    }
    this.index = next;
    this.render();
  }

  /// Re-place the current step against wherever its target now sits. Coalesced
  /// to one measurement per frame: scroll fires far faster than the layout can
  /// meaningfully change, and this reads geometry.
  private placeCurrent(): void {
    if (!this.running || this.repositionQueued) return;
    this.repositionQueued = true;
    requestAnimationFrame(() => {
      this.repositionQueued = false;
      const step = this.steps[this.index];
      if (this.running && step) this.place(step, { scroll: false });
    });
  }

  /// Position the cutout and the card against the live layout. Called on every
  /// step and on resize, because the thing being pointed at is a real element
  /// whose position depends on the window.
  private place(step: TourStep, options: { scroll: boolean } = { scroll: true }): void {
    const found = step.target
      ? document.querySelector<HTMLElement>(`[data-tour="${step.target}"]`)
      : null;
    // Present in the DOM is not the same as on screen. The audio fields are
    // hidden until the browser grants microphone access — which is precisely
    // the state a brand-new console is in — and a hidden element still returns
    // an element, with a zero-sized rect. Pointing at that drew a confident
    // 16px ring around nothing in the corner.
    const target = found && found.getBoundingClientRect().width > 0 ? found : null;

    if (!target) {
      // No target, or the control is not on screen (a picker hidden on this
      // engine, say). Centre the card and hide the ring rather than pointing
      // confidently at nothing.
      this.ring.style.display = "none";
      this.host?.classList.remove("has-ring");
      this.card.className = "tour-card tour-card-centre";
      this.card.style.top = "";
      this.card.style.left = "";
      return;
    }

    // Only when arriving at a step. Doing it on every scroll event would
    // fight the operator for control of the page.
    if (options.scroll) target.scrollIntoView({ block: "center", behavior: "smooth" });
    const r = target.getBoundingClientRect();
    const pad = 8;
    this.ring.style.display = "";
    this.host?.classList.add("has-ring");
    this.ring.style.top = `${r.top - pad}px`;
    this.ring.style.left = `${r.left - pad}px`;
    this.ring.style.width = `${r.width + pad * 2}px`;
    this.ring.style.height = `${r.height + pad * 2}px`;

    // Below the target when there is room, above when there is not, so the
    // card never covers the control it is describing.
    this.card.className = "tour-card";
    const cardHeight = this.card.offsetHeight || 200;
    const below = r.bottom + 14;
    const fitsBelow = below + cardHeight < window.innerHeight - 12;
    this.card.style.top = fitsBelow ? `${below}px` : `${Math.max(12, r.top - cardHeight - 14)}px`;
    this.card.style.left = `${Math.max(12, Math.min(r.left, window.innerWidth - 380))}px`;
  }

  /// Re-read the world and redraw. Safe to call from the store's subscription:
  /// the operator changing a setting is exactly when a step's target may move.
  render(): void {
    if (!this.running || !this.host) return;
    const step = this.steps[this.index];
    if (!step) {
      this.stop();
      return;
    }
    if (this.store.screen !== step.screen) this.store.navigate(step.screen);

    this.title.textContent = step.title;
    this.body.textContent = step.body;
    this.progress.textContent = `${this.index + 1}/${this.steps.length}`;
    this.backButton.style.display = this.index === 0 ? "none" : "";
    this.nextButton.textContent = this.index === this.steps.length - 1 ? "Done" : "Next";
    // A frame late on purpose: the screen may have just changed, and the
    // target's position is meaningless until it has been laid out.
    requestAnimationFrame(() => this.place(step));
  }
}
