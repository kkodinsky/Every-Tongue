import type { NamedKeyStore } from "../lib/settings";
import { el } from "./dom";

export interface KeyPickerDeps {
  keys: NamedKeyStore;
  /// The provider as the booth says it — "Google", since 2026-08-20 the only
  /// one. Used in the prose, so it names the account the money comes out of,
  /// not the vendor's product.
  provider: string;
  /// Where this provider hands out keys. Shown as a real link, because "add
  /// your API key" is the step most likely to stop a church that has never
  /// used a developer tool — and the answer is one URL, not a page of
  /// explanation. docs/API-KEYS.md carries the longer version, including the
  /// privacy difference between Google's free and paid tiers, which matters
  /// more for a sermon than for most things.
  keyUrl: string;
  /// Shape hint for the secret field, e.g. "AIza… or 53-char key".
  placeholder: string;
  onChange: () => void;
}

/// Picks which API key this console runs on, by name. The whole point is that
/// a console two people set up can answer "whose account is this billing?"
/// without opening DevTools — so the selection is a first-class dropdown, not a
/// single password box whose contents are invisible once saved.
///
/// Keys are added by name; the secret is write-only from here on — never read
/// back into an input, so a shoulder-surfed console cannot give one up.
///
/// There is no "use the built-in key" option any more (removed 2026-08-19).
/// While there was one it was the DEFAULT — an empty selection meant "bill the
/// deployment owner" — so a church that never got as far as pasting a key still
/// went live, on somebody else's account, without either side deciding to. An
/// empty selection now means exactly what it looks like: no key, and the setup
/// checklist says so.
export class KeyPicker {
  readonly element: HTMLElement;
  private readonly select: HTMLSelectElement;
  private readonly addButton: HTMLButtonElement;
  private readonly removeButton: HTMLButtonElement;
  private readonly form: HTMLElement;
  private readonly nameInput: HTMLInputElement;
  private readonly keyInput: HTMLInputElement;
  private readonly error: HTMLElement;
  private adding = false;
  private errorText: string | null = null;

  constructor(private readonly deps: KeyPickerDeps) {
    this.select = el("select", {
      onchange: (e) => {
        const value = (e.target as HTMLSelectElement).value;
        this.deps.keys.selectedId = value === "" ? null : value;
        this.deps.onChange();
      },
    });

    this.nameInput = el("input", {
      type: "text",
      autocomplete: "off",
      placeholder: "Whose key is this? e.g. an operator's key",
    });
    this.keyInput = el("input", {
      type: "password",
      autocomplete: "off",
      placeholder: this.deps.placeholder,
    });
    this.error = el("div", { class: "test-result bad" });

    this.form = el("div", { class: "key-form" }, [
      el("div", { class: "field" }, [el("label", {}, ["Name"]), this.nameInput]),
      el("div", { class: "field" }, [el("label", {}, ["Key"]), this.keyInput]),
      this.error,
      el("div", { class: "row" }, [
        el("button", { onclick: () => this.save() }, ["Save key"]),
        el("button", { class: "subtle", onclick: () => this.closeForm() }, ["Cancel"]),
      ]),
    ]);

    this.addButton = el(
      "button",
      {
        class: "subtle",
        onclick: () => {
          this.adding = true;
          this.deps.onChange();
          this.nameInput.focus();
        },
      },
      ["+ Add a key"],
    );
    this.removeButton = el("button", { class: "subtle", onclick: () => this.remove() }, ["Remove"]);

    this.element = el("div", {}, [
      el("div", { class: "field" }, [
        el("label", {}, ["API key"]),
        this.select,
        // "Only in this browser" stopped being true on 2026-08-31, when a
        // church could opt to carry keys between machines as ciphertext (see
        // lib/keySync.ts). The sentence now says what actually leaves: the key
        // goes to the provider, and at most a sealed copy goes to the server.
        el("label", { class: "hint" }, [
          `Which ${this.deps.provider} account this console's usage bills to. ` +
            `Keys live in this browser and go straight to ${this.deps.provider}; if this organization ` +
            `backs them up, only an encrypted copy leaves, sealed under a passphrase we never hold. ` +
            `No key yet? Get one at `,
          el("a", { href: this.deps.keyUrl, target: "_blank", rel: "noopener" }, [
            this.deps.keyUrl.replace(/^https:\/\//, ""),
          ]),
        ]),
      ]),
      el("div", { class: "row" }, [this.addButton, this.removeButton]),
      this.form,
    ]);
  }

  private save(): void {
    const name = this.nameInput.value.trim();
    const key = this.keyInput.value.trim();
    // Named on purpose: an unnamed key in the dropdown would defeat the point.
    if (!name || !key) {
      this.errorText = !name ? "Give the key a name." : "Paste the key.";
      this.deps.onChange();
      return;
    }
    // Selecting the new key immediately is the intent behind adding one —
    // and it makes the billing switch visible in the dropdown right away.
    this.deps.keys.selectedId = this.deps.keys.add(name, key).id;
    this.closeForm();
  }

  private remove(): void {
    const id = this.deps.keys.selectedId;
    if (id === null) return; // nothing selected, nothing to remove
    this.deps.keys.remove(id);
    this.deps.onChange();
  }

  private closeForm(): void {
    this.adding = false;
    this.errorText = null;
    this.nameInput.value = "";
    this.keyInput.value = "";
    this.deps.onChange();
  }

  /// Repaints from storage. `disabled` locks the whole picker while a session
  /// is live — switching billing mid-service would mean a reconnect.
  update(disabled: boolean): void {
    const keys = this.deps.keys.list();
    const selected = this.deps.keys.selectedId;
    // The empty entry is a prompt, not a fallback — there is nothing behind it
    // to fall back TO. Its wording changes with whether any key exists, because
    // "No key selected" in front of an empty list tells a first-time operator
    // nothing about what to do next.
    const want = [
      { value: "", label: keys.length === 0 ? "No key yet — add one below" : "No key selected" },
      ...keys.map((k) => ({ value: k.id, label: k.name })),
    ];
    // Rebuild only on a real change, so an open dropdown is never yanked away.
    const signature = want.map((o) => `${o.value} ${o.label}`).join("|");
    if (this.select.dataset.options !== signature) {
      this.select.dataset.options = signature;
      this.select.replaceChildren(...want.map((o) => el("option", { value: o.value }, [o.label])));
    }
    this.select.value = selected ?? "";
    this.select.disabled = disabled;

    this.form.style.display = this.adding ? "" : "none";
    this.addButton.style.display = this.adding ? "none" : "";
    this.addButton.disabled = disabled;
    // Nothing selected, nothing to remove.
    this.removeButton.style.display = this.adding || selected === null ? "none" : "";
    this.removeButton.disabled = disabled;
    this.error.style.display = this.errorText ? "" : "none";
    this.error.textContent = this.errorText ? `✗ ${this.errorText}` : "";
  }
}
