// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Settings, type KeyValueStorage } from "../../lib/settings";
import { offlineSignal } from "../testing/fakes";
import { AppStore } from "../store";
import { GateScreen } from "./gateScreen";
import type { AccountState } from "../../lib/account";

const fakeStorage = (): KeyValueStorage => {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
};

/// The door renders off `account.state` alone, so a test drives it by setting
/// that state directly — no Supabase, no network, no auth events.
const mount = (state: AccountState) => {
  const store = new AppStore({
    signal: offlineSignal(),
    settings: new Settings(fakeStorage()),
    audioElement: document.createElement("audio"),
  });
  store.account.state = state;
  const host = document.createElement("div");
  const gate = new GateScreen(store);
  gate.mount(host);
  // What app.ts does: a store change repaints the door. Without this a click
  // that only calls emit() would appear to do nothing.
  store.subscribe(() => gate.update());
  return { host, gate, store };
};

const text = (host: HTMLElement) => host.textContent?.replace(/\s+/g, " ") ?? "";

/// Visible means "actually offered to the operator", so this walks ancestors.
/// The console hides by toggling `display` rather than by rebuilding — a check
/// on the element's own style alone would call a button inside a hidden section
/// available.
const visible = (el: Element | null | undefined): boolean => {
  let node: Element | null = (el as Element) ?? null;
  if (!node) return false;
  while (node) {
    if ((node as HTMLElement).style?.display === "none") return false;
    node = node.parentElement;
  }
  return true;
};

/// Buttons the operator can actually press. A hidden one is not on offer.
const button = (host: HTMLElement, label: RegExp) =>
  [...host.querySelectorAll("button")].find(
    (b) => label.test(b.textContent ?? "") && visible(b),
  );

/// Fields actually on screen. Same reason as `button`: the door keeps every
/// form in the DOM and toggles `display`, so counting all inputs would count
/// the sign-in password box while the reset form is showing.
const inputs = (host: HTMLElement) =>
  [...host.querySelectorAll("input")].filter((i) => visible(i));

describe("forgetting a password", () => {
  let host: HTMLElement;

  beforeEach(() => {
    host = mount({ kind: "signed-out" }).host;
  });

  it("keeps the form in place while sampling a language and hides a revealed password on reset", () => {
    const password = inputs(host)[1]!;
    password.value = "typed here";
    button(host, /^Show$/)!.click();
    expect(password.type).toBe("text");
    button(host, /Español/)!.click();
    expect(host.querySelector(".poster-title")?.textContent).toContain("Una voz");
    expect(inputs(host)[1]).toBe(password);
    expect(password.value).toBe("typed here");
    button(host, /forgot/i)!.click();
    expect(password.type).toBe("password");
    button(host, /back|cancel/i)!.click();
    expect(password.value).toBe("");
    expect(button(host, /^Show$/)?.getAttribute("aria-pressed")).toBe("false");
  });

  /// Without this there is no way in at all: the console has no other route to a
  /// reset, and the email templates it would trigger were unreachable.
  it("offers a way out of a forgotten password from the sign-in door", () => {
    expect(button(host, /forgot/i)).toBeTruthy();
  });

  it("swaps the password field for an address field when asked", () => {
    button(host, /forgot/i)!.click();
    // The password box is the thing a person who has forgotten it cannot fill.
    expect(inputs(host).some((i) => i.type === "password")).toBe(false);
    expect(inputs(host).some((i) => i.type === "email")).toBe(true);
    expect(button(host, /send/i)).toBeTruthy();
  });

  it("lets someone who has remembered it go back to signing in", () => {
    button(host, /forgot/i)!.click();
    button(host, /back|cancel/i)!.click();
    expect(inputs(host).some((i) => i.type === "password")).toBe(true);
  });
});

describe("after the reset email is sent", () => {
  it("says to go and read it, and stops offering the form again", () => {
    const { host } = mount({ kind: "reset-sent", email: "operator@example.org" });
    expect(text(host)).toContain("operator@example.org");
    // No second Send: a person who clicks it twice has spent the first link.
    expect(button(host, /send/i)).toBeFalsy();
  });
});

describe("while the account is still being looked up", () => {
  /// Since 2026-11-08 there is no way around the door: self-serve is a paid
  /// plan and the account is what it hangs on.
  it("offers no way into the console without an account", () => {
    const { host, gate } = mount({ kind: "loading" });
    expect(button(host, /without an account/i)).toBeFalsy();
    expect(gate.blocks).toBe(true);
  });

  // The forms themselves stay put until the lookup settles: a sign-in submitted
  // against a session that is about to resolve would race it.
  it("does not offer sign-in while a request is in flight", () => {
    const { host } = mount({ kind: "loading" });
    expect(button(host, /^Sign in$/)).toBeFalsy();
  });
});

describe("arriving on a recovery link", () => {
  let host: HTMLElement;

  beforeEach(() => {
    host = mount({ kind: "recovering", email: "operator@example.org" }).host;
  });

  /// The whole point of the `recovering` state. A recovery link carries a real
  /// session, so the console must ask for a new password rather than letting
  /// someone straight in on a link that is sitting in a mailbox.
  it("asks for a new password instead of opening the console", () => {
    expect(inputs(host).filter((i) => i.type === "password")).toHaveLength(1);
    expect(button(host, /set|save/i)).toBeTruthy();
  });

  it("names whose password is being set", () => {
    expect(text(host)).toContain("operator@example.org");
  });

  /// Skipping here would leave the operator signed in on a recovery session with
  /// their old password still in force — the exact half-finished state this
  /// flow exists to prevent.
  it("offers no way to skip past setting the password", () => {
    expect(visible(host.querySelector(".gate-skip"))).toBe(false);
  });

  /// The escape hatch lives in its own hairline-separated panel. Hiding only the
  /// row inside it leaves an empty band under the form, which reads as a layout
  /// that broke rather than as a section that does not apply.
  it("does not leave an empty panel where the escape hatch was", () => {
    expect(visible(host.querySelector(".gate-foot"))).toBe(false);
  });

  it("does not offer sign-in or account creation mid-reset", () => {
    expect(button(host, /^Sign in$/)).toBeFalsy();
    expect(button(host, /create an account/i)).toBeFalsy();
  });
});

describe("the sign-in form", () => {
  it("masks the next attempt even if the request ends without a state change", async () => {
    const { host, store } = mount({ kind: "signed-out" });
    vi.spyOn(store.account, "signIn").mockResolvedValue(undefined);
    const [email, password] = inputs(host);
    email!.value = "operator@example.org";
    password!.value = "typed here";
    const toggle = button(host, /^Show$/)!;
    toggle.click();
    expect(toggle.getAttribute("aria-label")).toBe("Hide password");
    button(host, /^Sign in$/)!.click();
    await vi.waitFor(() => expect(password!.value).toBe(""));
    expect(password!.type).toBe("password");
    expect(toggle.getAttribute("aria-label")).toBe("Show password");
  });

  // Supabase answers an empty sign-up with "Anonymous sign-ins are disabled",
  // which is what an operator saw after pressing Create an account first.
  it("asks for an email and a password before creating an account", () => {
    const { host, store } = mount({ kind: "signed-out" });
    const signUp = vi.spyOn(store.account, "signUp");
    button(host, /create an account/i)!.click();
    expect(signUp).not.toHaveBeenCalled();
    expect(text(host)).toContain("enter your email and choose a password");
    expect(text(host)).not.toContain("Anonymous");
  });

  it("asks for a password long enough before creating an account", () => {
    const { host, store } = mount({ kind: "signed-out" });
    const signUp = vi.spyOn(store.account, "signUp");
    (host.querySelector('input[type="email"]') as HTMLInputElement).value = "ada@example.org";
    (host.querySelector('input[type="password"]') as HTMLInputElement).value = "elevenchars";
    button(host, /create an account/i)!.click();
    expect(signUp).not.toHaveBeenCalled();
    expect(text(host)).toContain("at least 12 characters");
  });
});

describe("the ways back out of a notice", () => {
  /// Neither "check your email" had one: a mistyped address meant a reload.
  it("offers Back to sign in after a reset email", () => {
    const { host, store } = mount({ kind: "reset-sent", email: "operator@example.org" });
    button(host, /back to sign in/i)!.click();
    expect(store.account.state.kind).toBe("signed-out");
    expect(inputs(host).some((i) => i.type === "password")).toBe(true);
  });

  /// The real path: Forgot → Send → Back. The door remembered it was on the
  /// reset form, so "Back to sign in" reopened "Reset your password".
  it("lands on the sign-in form after the whole forgot-password flow", () => {
    const { host, store } = mount({ kind: "signed-out" });
    button(host, /forgot/i)!.click();
    store.account.state = { kind: "reset-sent", email: "operator@example.org" };
    store.emit();

    button(host, /back to sign in/i)!.click();

    expect(text(host)).toContain("Sign in to your organization");
    expect(inputs(host).some((i) => i.type === "password")).toBe(true);
  });

  it("tells a new account to confirm, without the sign-in form or an error", () => {
    const { host } = mount({ kind: "confirm-sent", email: "new@church.org" });
    expect(text(host)).toContain("Check your email");
    expect(text(host)).toContain("new@church.org");
    expect(inputs(host)).toHaveLength(0);
    expect(visible(host.querySelector(".gate-error"))).toBe(false);
    expect(button(host, /back to sign in/i)).toBeTruthy();
  });
});

describe("naming the organization", () => {
  it("says why it was refused, and stays on the naming step", async () => {
    const { host, store } = mount({ kind: "no-church", email: "new@church.org" });
    store.account.createChurch = async () => "That name is taken.";
    const name = inputs(host).find((i) => i.type === "text")!;
    name.value = "Grace Church";

    button(host, /create organization/i)!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(text(host)).toContain("That name is taken.");
    expect(button(host, /create organization/i)).toBeTruthy();
    expect(inputs(host).some((i) => i.type === "password")).toBe(false);
  });
});
