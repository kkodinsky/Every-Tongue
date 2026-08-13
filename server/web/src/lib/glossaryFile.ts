/// Validation for an operator-supplied glossary file (the Gemini engine's
/// translation notes). Pure text-in/verdict-out so the rules are unit-tested;
/// the Settings screen owns the actual FileReader/drop plumbing.
///
/// The glossary rides in every session's systemInstruction, so the caps here
/// are about what a live translation session can carry, not what a disk can
/// hold: a whole book pasted in would slow and degrade every utterance.

/// What the file picker offers. Word/Pages documents are deliberately not
/// accepted — .docx is a zip that reads as garbage; the operator exports as
/// plain text instead, and the error message says so.
export const GLOSSARY_ACCEPT = ".txt,.md,.csv,text/plain,text/markdown,text/csv";

export const GLOSSARY_MAX_BYTES = 64 * 1024;

export type GlossaryCheck = { ok: true; text: string } | { ok: false; error: string };

const TEXT_EXTENSIONS = new Set(["txt", "md", "markdown", "csv"]);

/// Validate a dropped file's name + decoded text. Returns the text to store
/// (trimmed of trailing whitespace) or a message written for the sound booth.
export function checkGlossaryFile(name: string, text: string): GlossaryCheck {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  if (ext && !TEXT_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      error: `.${ext} is not a plain-text format — export the document as .txt or .md first (Word: File → Save As → Plain Text).`,
    };
  }
  // A binary file force-decoded as UTF-8 shows up as NULs or replacement
  // characters; either means this was never a text file.
  if (text.includes("\u0000") || text.includes("�")) {
    return {
      ok: false,
      error: `${name} doesn't read as text — export the document as .txt or .md and try again.`,
    };
  }
  const trimmed = text.replace(/\s+$/, "");
  if (!trimmed.trim()) {
    return { ok: false, error: `${name} is empty.` };
  }
  const bytes = new TextEncoder().encode(trimmed).length;
  if (bytes > GLOSSARY_MAX_BYTES) {
    return {
      ok: false,
      error: `${name} is ${Math.round(bytes / 1024)} KB — the glossary rides along with every live session, so keep it under ${GLOSSARY_MAX_BYTES / 1024} KB of terms, not prose.`,
    };
  }
  return { ok: true, text: trimmed };
}

/// "6.2 KB" for the Settings state line.
export function formatGlossarySize(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}
