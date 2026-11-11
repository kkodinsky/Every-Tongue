/// Tiny DOM helpers. The whole point of the multi-screen rewrite is that a
/// screen builds its nodes ONCE and then patches them — never re-serializes
/// HTML — so `<details>`, scroll position, and dropdown focus survive updates.
/// Building with createElement + textContent (not innerHTML) also means caption
/// and error text can never inject markup.
type Attrs = Record<string, string | number | boolean | ((e: Event) => void)>;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value as (e: Event) => void);
    } else if (key === "class") {
      node.className = String(value);
    } else if (typeof value === "boolean") {
      if (value) node.setAttribute(key, "");
    } else {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

let fieldIds = 0;

/// Tie every `.field`'s label and hint to the control beside them.
///
/// The screens build a field as label + control + hint, three siblings. The
/// text sat next to the control and was never attached to it, so a screen
/// reader announced "edit text" for Email and "combo box" for Input channel,
/// and clicking a label focused nothing (2026-11-11 review). Done here in one
/// pass rather than at twenty-odd call sites, and safe to run again: a label
/// that already points somewhere is left alone.
export function linkFieldLabels(root: ParentNode): void {
  for (const field of Array.from(root.querySelectorAll<HTMLElement>(".field"))) {
    const control = Array.from(
      field.querySelectorAll<HTMLElement>("input, select, textarea"),
    ).find((c) => c.closest("label") === null && c.closest(".field") === field);
    if (!control) continue;
    const labels = Array.from(field.children).filter(
      (child): child is HTMLLabelElement => child.tagName === "LABEL",
    );
    const name = labels.find((l) => !l.classList.contains("hint"));
    const hint = labels.find((l) => l.classList.contains("hint"));
    if (name && !name.htmlFor) {
      if (!control.id) control.id = `field-${++fieldIds}`;
      name.htmlFor = control.id;
    }
    if (hint && !control.hasAttribute("aria-describedby")) {
      if (!hint.id) hint.id = `field-hint-${++fieldIds}`;
      control.setAttribute("aria-describedby", hint.id);
    }
  }
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function clockTime(atMs: number): string {
  const d = new Date(atMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

/// How many overlays currently hold `target` inert. Counted rather than
/// toggled: the patch-notes panel and the projected QR sheet both cover the
/// console, and with a bare set/remove whichever closed first un-inerted the
/// console under the other — Tab reached END SESSION behind a projected code.
const inertHolds = new WeakMap<Element, number>();

/// Make `target` inert — not focusable, not clickable, not read aloud — for as
/// long as the returned release function has not been called. setAttribute
/// rather than the `inert` property: the overlays hang off <body>, outside the
/// app root, so this covers exactly the console and nothing else, and the
/// attribute form works in every DOM, test DOMs included, where the property
/// may not exist.
export function holdInert(target: Element): () => void {
  inertHolds.set(target, (inertHolds.get(target) ?? 0) + 1);
  target.setAttribute("inert", "");
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (inertHolds.get(target) ?? 1) - 1;
    if (left > 0) {
      inertHolds.set(target, left);
      return;
    }
    inertHolds.delete(target);
    target.removeAttribute("inert");
  };
}

/// Whether the pointer is holding this range input right now. A slider keeps
/// focus after release, so "focused" is the wrong test for "leave it alone":
/// it would stop following every other control until the operator clicks
/// elsewhere. Only an active drag must not be written under.
export function pointerHeld(input: HTMLInputElement): () => boolean {
  let held = false;
  const release = () => {
    held = false;
    document.removeEventListener("pointerup", release);
    document.removeEventListener("pointercancel", release);
    window.removeEventListener("blur", release);
  };
  // The release is listened for on the document, and only while held: the
  // pointer is often let go outside the thumb, and a screen built more than
  // once must not leave a listener behind per build.
  input.addEventListener("pointerdown", () => {
    held = true;
    document.addEventListener("pointerup", release);
    document.addEventListener("pointercancel", release);
    // A drag the window loses mid-way may never see its pointerup.
    window.addEventListener("blur", release);
  });
  input.addEventListener("change", release);
  input.addEventListener("lostpointercapture", release);
  return () => held;
}
