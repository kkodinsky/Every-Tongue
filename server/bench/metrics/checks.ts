/// Pass-or-fail checks: things a translation has to do that can be decided
/// without anyone's opinion.
///
/// An overlap score says how close a translation is to one reference, and a
/// judge says what it thinks. Neither is a definition. These are: each check
/// names an outcome fixed before the run (the model spoke, in the right
/// language, said the whole thing, kept this name, did not say that word), and
/// a translation either meets it or does not. The same input always gives the
/// same answer, on any machine, for any target language.
///
/// Two kinds. Checks that need nothing written by hand apply to every
/// translation. Checks a corpus author writes (required terms, forbidden terms)
/// apply to the recordings they are written for, and are where a benchmark
/// says what matters to the people it is for.

import { chrfpp, isUnsegmented, normalize } from "./text";

export const CHECKS = ["spoke", "language", "notEcho", "noLoop", "complete", "terms", "forbidden", "numbers"] as const;
export type CheckName = (typeof CHECKS)[number];

/// The checks a translation must pass to count as passed. `numbers` is left
/// out, and reported beside it: a model that says "nineteen forty-five" where
/// the reference writes 1945 is right, and telling the two apart takes a
/// number grammar for every target language. Until a corpus spells its numbers
/// as required terms, a missed digit is a warning, not a verdict.
export const GATING: readonly CheckName[] = ["spoke", "language", "notEcho", "noLoop", "complete", "terms", "forbidden"];

export interface CheckInput {
  /// The translation.
  output: string;
  target: string;
  /// What was said, in the source language.
  transcript: string;
  sourceLang: string;
  reference: string | null;
  /// Terms that must appear. `a|b` accepts either.
  terms?: readonly string[];
  /// Terms that must not appear: a known mistranslation, a source-language
  /// word left untranslated. `a|b` forbids both.
  forbidden?: readonly string[];
}

/// true passed, false failed, null does not apply to this translation.
export type CheckResults = Record<CheckName, boolean | null>;

/// The script each language is written in, as a Unicode property. A language
/// written in more than one (Serbian) or not listed is not checked.
const SCRIPTS: Record<string, string> = {
  Cyrillic: "ru uk bg be mk kk ky mn tg",
  Arabic: "ar fa ur ps",
  Devanagari: "hi mr ne",
  Han: "zh",
  Hangul: "ko",
  Thai: "th",
  Greek: "el",
  Hebrew: "he",
  Bengali: "bn",
  Tamil: "ta",
  Telugu: "te",
  Gujarati: "gu",
  Kannada: "kn",
  Malayalam: "ml",
  Gurmukhi: "pa",
  Armenian: "hy",
  Georgian: "ka",
  Khmer: "km",
  Lao: "lo",
  Myanmar: "my",
  Sinhala: "si",
  Ethiopic: "am",
  Latin:
    "en et fi sv no nb da de fr es pt it nl pl cs sk sl hr ro hu lt lv tr id ms vi tl fil sw af ca is ga sq eu gl cy mt az uz",
};

const SCRIPT_OF = new Map<string, RegExp[]>();
for (const [script, codes] of Object.entries(SCRIPTS)) {
  // Script_Extensions, not Script: marks shared between scripts (the Japanese
  // long-vowel bar, Arabic and Devanagari punctuation-letters) belong to each.
  for (const code of codes.split(" ")) SCRIPT_OF.set(code, [new RegExp(`\\p{scx=${script}}`, "gu")]);
}
// Japanese is written in three scripts at once.
SCRIPT_OF.set("ja", [/[\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Han}]/gu]);

/// Written without spaces between words, like the languages text.ts scores by
/// character, but not in its list.
const UNSPACED = new Set(["km", "lo", "my"]);

const base = (lang: string) => lang.toLowerCase().split("-")[0]!;

/// Share of the letters in `text` that are in the script `lang` is written in.
/// Null when the language's script is not known here or there are no letters.
export function scriptShare(text: string, lang: string): number | null {
  const scripts = SCRIPT_OF.get(base(lang));
  if (!scripts) return null;
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return null;
  const joined = letters.join("");
  const own = scripts.reduce((sum, script) => sum + (joined.match(script)?.length ?? 0), 0);
  return Math.min(1, own / letters.length);
}

function tokens(text: string, lang: string): string[] {
  const clean = normalize(text);
  if (clean === "") return [];
  return isUnsegmented(lang) ? [...clean.replace(/ /g, "")] : clean.split(" ");
}

/// How many times the most repeated run of `n` tokens occurs.
export function maxRepeat(items: readonly string[], n: number): number {
  const counts = new Map<string, number>();
  let most = 0;
  for (let i = 0; i + n <= items.length; i++) {
    const key = items.slice(i, i + n).join("\u0001");
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count > most) most = count;
  }
  return most;
}

/// Numbers written in digits, as digit strings: "1,517" and "1 517" are 1517,
/// "3.5" is 3.5. Single digits are left out; they are as often written as
/// words, in every language.
export function numbersIn(text: string): string[] {
  // Thousands in groups of three (one to three digits first, so "1945 300
  // people" stays two numbers), or a plain run of digits; then a decimal part.
  const found = text.normalize("NFKC").match(/(?<!\d)\d{1,3}(?:[.,  ]\d{3})+(?!\d)(?:[.,]\d+)?|\d+(?:[.,]\d+)?/g) ?? [];
  return found
    .map((raw) => {
      const grouped = raw.replace(/[.,  ](?=\d{3}(?:\D|$))/g, "");
      return grouped.replace(",", ".");
    })
    .filter((n) => n.replace(/\D/g, "").length >= 2);
}

/// Lowercased, with every mark of punctuation a space: unlike `normalize`,
/// which joins "l'art" into one word.
function separated(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}]/gu, " ").replace(/\s+/g, " ").trim();
}

function forbiddenForm(term: string): { text: string; stem: boolean } {
  const stem = term.trim().endsWith("*");
  return { text: separated(term), stem };
}

function alternatives(term: string): string[] {
  return term.split("|").map(normalize).filter(Boolean);
}

/// A translation this much shorter or longer than the reference has dropped
/// part of what was said, or kept talking. Wide on purpose: languages and
/// translators differ in length, and this is for the half that went missing,
/// not for a concise sentence.
const SHORTEST = 0.5;
const LONGEST = 2;
/// A run of four words said four times over is a loop, unless the reference
/// repeats itself nearly as much (a refrain, a list). Where a language is
/// written without spaces the tokens are characters, and four of those is a
/// verb ending, not a phrase: there the run is twelve.
const LOOP_RUN = 4;
const LOOP_RUN_UNSEGMENTED = 12;
const LOOP_TIMES = 4;
/// Share of letters that must be in the target's script: this much of what
/// the reference itself has (a sentence full of foreign names is mostly not in
/// its own script either), or this much outright when there is no reference.
const SCRIPT_OF_REFERENCE = 0.6;
const SCRIPT_ALONE = 0.5;
/// Fewer letters or words than this say too little to judge by.
const MIN_LETTERS = 12;
const MIN_LETTERS_NONE = 4;
const SCRIPT_REFERENCE_FLOOR = 0.3;
const MIN_ECHO_TOKENS = 6;

export function runChecks(input: CheckInput): CheckResults {
  const output = normalize(input.output);
  const spoke = output !== "";
  const results: CheckResults = {
    spoke,
    language: null,
    notEcho: null,
    noLoop: null,
    complete: null,
    terms: null,
    forbidden: null,
    numbers: null,
  };

  const wanted = (input.terms ?? []).map(alternatives).filter((t) => t.length > 0);
  // Silence fails `spoke`, which is enough; it is not also a missed term.
  if (spoke && wanted.length > 0) results.terms = wanted.every((options) => options.some((option) => output.includes(option)));
  // A forbidden term is a whole word, or run of words: "art" must not fail
  // "heart" or "article". Written with a trailing star it is a stem, and any
  // ending counts: "Непал*" catches "Непале". Matched on text where
  // apostrophes and hyphens separate words, so "l'art" holds the word "art".
  // Where a language puts no spaces between words there is nothing to anchor
  // on, and a term is matched anywhere.
  const banned = (input.forbidden ?? []).flatMap((term) => term.split("|")).map(forbiddenForm).filter((f) => f.text !== "");
  if (spoke && banned.length > 0) {
    const words = ` ${separated(input.output)} `;
    const anywhere = isUnsegmented(input.target) || UNSPACED.has(base(input.target));
    results.forbidden = !banned.some(({ text, stem }) =>
      anywhere ? words.replace(/ /g, "").includes(text.replace(/ /g, "")) : words.includes(stem ? ` ${text}` : ` ${text} `),
    );
  }

  const reference = input.reference;
  const expected = reference === null ? [] : [...new Set(numbersIn(reference))];
  if (spoke && expected.length > 0) {
    const said = new Set(numbersIn(input.output));
    results.numbers = expected.every((n) => said.has(n));
  }

  // Everything below describes what was said. A silent translation fails
  // `spoke`, which is enough to fail it; it is not also a wrong language.
  if (!spoke) return results;

  const share = scriptShare(input.output, input.target);
  const ofReference = reference === null ? null : scriptShare(reference, input.target);
  // A reference that is itself mostly in another script (a line of product
  // names) says nothing about what script the translation should be in.
  if (share !== null && (ofReference === null || ofReference >= SCRIPT_REFERENCE_FLOOR)) {
    const letters = input.output.match(/\p{L}/gu)?.length ?? 0;
    if (letters >= MIN_LETTERS) {
      results.language = share >= (ofReference === null ? SCRIPT_ALONE : Math.min(SCRIPT_ALONE, ofReference * SCRIPT_OF_REFERENCE));
    } else if (letters >= MIN_LETTERS_NONE) {
      // Too short to weigh a share, long enough to see that none of it is.
      results.language = share > 0;
    }
  }

  // The source said back instead of translated: closer to the transcript than
  // to the reference, and close to the transcript outright. Related languages
  // share names and loanwords, so nearness to the transcript alone proves
  // nothing; it has to beat the reference by a clear margin.
  const toSource = chrfpp(input.output, input.transcript, input.sourceLang);
  if (reference !== null) {
    const toReference = chrfpp(input.output, reference, input.target);
    results.notEcho = !(toSource >= 50 && toSource >= toReference + 15);
  } else if (tokens(input.transcript, input.sourceLang).length >= MIN_ECHO_TOKENS) {
    // Without a reference to weigh against, only a sentence of some length
    // can be called an echo: three place names are the same in any language.
    results.notEcho = toSource < 70;
  }

  const said = tokens(input.output, input.target);
  const runLength = isUnsegmented(input.target) ? LOOP_RUN_UNSEGMENTED : LOOP_RUN;
  const allowed = reference === null ? 1 : Math.max(1, maxRepeat(tokens(reference, input.target), runLength));
  results.noLoop = maxRepeat(said, runLength) < Math.max(LOOP_TIMES, allowed + 2);

  if (reference !== null) {
    const length = normalize(reference).replace(/ /g, "").length;
    if (length >= 20) {
      const ratio = output.replace(/ /g, "").length / length;
      results.complete = ratio >= SHORTEST && ratio <= LONGEST;
    }
  }
  return results;
}

/// Passed every gating check that applied. Null when none did, which cannot
/// happen for a translation that ran: `spoke` always applies.
export function passed(results: CheckResults): boolean {
  return GATING.every((name) => results[name] !== false);
}

/// The gating checks a translation failed, for showing why.
export function failures(results: CheckResults): CheckName[] {
  return GATING.filter((name) => results[name] === false);
}
