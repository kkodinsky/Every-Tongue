// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { Settings, type KeyValueStorage } from "../../lib/settings";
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
  /// `loading` is the state a configured deployment OPENS in, and it ends only
  /// when the network answers. On a dead church network that is never — so the
  /// local path has to be on offer here, or an operator with a working console
  /// on disk is stranded behind a spinner at 10:55 on a Sunday.
  it("still offers the console without an account", () => {
    const { host } = mount({ kind: "loading" });
    expect(visible(host.querySelector(".gate-skip"))).toBe(true);
    expect(visible(host.querySelector(".gate-foot"))).toBe(true);
    expect(button(host, /without an account/i)).toBeTruthy();
  });

  it("lets that button actually open the console", () => {
    const { host, gate } = mount({ kind: "loading" });
    expect(gate.blocks).toBe(true);
    button(host, /without an account/i)!.click();
    expect(gate.blocks).toBe(false);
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
