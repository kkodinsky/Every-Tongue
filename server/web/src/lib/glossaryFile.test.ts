import { describe, expect, it } from "vitest";
import { checkGlossaryFile, formatGlossarySize, GLOSSARY_MAX_BYTES } from "./glossaryFile";

describe("checkGlossaryFile", () => {
  it("accepts markdown and returns the text trimmed of trailing whitespace", () => {
    const verdict = checkGlossaryFile("glossary.md", "# Terms\ngrace → arm\n\n\n");
    expect(verdict).toEqual({ ok: true, text: "# Terms\ngrace → arm" });
  });

  it("accepts .txt and .csv, and a name with no extension", () => {
    for (const name of ["terms.txt", "terms.csv", "glossary"]) {
      expect(checkGlossaryFile(name, "grace,arm,благодать").ok).toBe(true);
    }
  });

  it("rejects a non-text extension with export advice — a .docx would decode as garbage", () => {
    const verdict = checkGlossaryFile("glossary.docx", "PK…zip bytes…");
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.error).toContain("Plain Text");
  });

  it("rejects binary content even under a text extension", () => {
    const verdict = checkGlossaryFile("terms.txt", "abc\u0000def");
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.error).toContain("doesn't read as text");
  });

  it("rejects an empty file by name", () => {
    const verdict = checkGlossaryFile("terms.md", "   \n  ");
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.error).toContain("empty");
  });

  it("rejects a file over the cap — the glossary rides in every live session", () => {
    const verdict = checkGlossaryFile("book.md", "x".repeat(GLOSSARY_MAX_BYTES + 1));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.error).toContain("KB");
  });
});

describe("formatGlossarySize", () => {
  it("reports bytes below 1 KB and kilobytes above", () => {
    expect(formatGlossarySize("abc")).toBe("3 B");
    expect(formatGlossarySize("x".repeat(6349))).toBe("6.2 KB");
  });
});
