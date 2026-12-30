/// Text metrics: reference overlap (chrF++), hearing accuracy (word or
/// character error rate), and required-term recall.
///
/// Everything here compares TRANSCRIPTS OF SPEECH, so text is normalized first:
/// case and punctuation are a property of whoever wrote the transcript, not of
/// what was said, and scoring them would reward a model for its transcriber's
/// comma habits.

/// Lowercase, Unicode-normalize, drop punctuation and symbols, collapse spaces.
export function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    // Apostrophes and hyphens inside a word join it; elsewhere they are noise.
    .replace(/(?<=\p{L})['’‑-](?=\p{L})/gu, "")
    .replace(/[\p{P}\p{S}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/// Languages written without spaces between words, where "word" error rate
/// would be measuring the tokenizer. They are scored by character.
const UNSEGMENTED = new Set(["zh", "ja", "th"]);

export function isUnsegmented(lang: string): boolean {
  return UNSEGMENTED.has(lang.toLowerCase().split("-")[0]!);
}

function ngrams<T>(items: readonly T[], n: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i + n <= items.length; i++) {
    const key = items.slice(i, i + n).join("\u0001");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function overlap(hyp: Map<string, number>, ref: Map<string, number>): { match: number; hyp: number; ref: number } {
  let match = 0;
  let hypTotal = 0;
  let refTotal = 0;
  for (const [key, count] of hyp) {
    hypTotal += count;
    match += Math.min(count, ref.get(key) ?? 0);
  }
  for (const count of ref.values()) refTotal += count;
  return { match, hyp: hypTotal, ref: refTotal };
}

const CHAR_ORDER = 6;
const WORD_ORDER = 2;
const BETA = 2;

/// chrF++ (Popović 2017), 0 to 100: F-score over character 1- to 6-grams and
/// word 1- and 2-grams, recall weighted twice precision.
///
/// Chosen over BLEU because the languages that matter here are heavily
/// inflected. Estonian has fourteen cases; a translation with the right word
/// in a neighbouring case shares most of its characters with the reference and
/// none of its word tokens, and BLEU scores that the same as a wrong word.
///
/// Sentence-level, on normalized text. Orders one side is too short to have
/// are left out of the average, as sacreBLEU does.
///
/// For a language written without spaces the word half is dropped (plain
/// chrF): "words" there are whatever the transcriber happened to space apart.
export function chrfpp(hypothesis: string, reference: string, lang = ""): number {
  const hyp = normalize(hypothesis);
  const ref = normalize(reference);
  if (ref === "") return hyp === "" ? 100 : 0;
  if (hyp === "") return 0;

  const hypChars = [...hyp.replace(/ /g, "")];
  const refChars = [...ref.replace(/ /g, "")];
  const hypWords = hyp.split(" ");
  const refWords = ref.split(" ");

  let precision = 0;
  let recall = 0;
  let orders = 0;
  const add = (h: readonly string[], r: readonly string[], n: number) => {
    const o = overlap(ngrams(h, n), ngrams(r, n));
    if (o.hyp === 0 || o.ref === 0) return;
    precision += o.match / o.hyp;
    recall += o.match / o.ref;
    orders += 1;
  };
  for (let n = 1; n <= CHAR_ORDER; n++) add(hypChars, refChars, n);
  if (!isUnsegmented(lang)) for (let n = 1; n <= WORD_ORDER; n++) add(hypWords, refWords, n);
  if (orders === 0) return 0;

  const p = precision / orders;
  const r = recall / orders;
  if (p + r === 0) return 0;
  return (100 * (1 + BETA * BETA) * p * r) / (BETA * BETA * p + r);
}

/// Levenshtein distance over tokens, in two rows.
export function editDistance<T>(a: readonly T[], b: readonly T[]): number {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let next = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    next[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      next[j] = Math.min(prev[j]! + 1, next[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, next] = [next, prev];
  }
  return prev[b.length]!;
}

/// How wrongly the model heard the speaker: edits needed to turn its transcript
/// into the true one, per token of the true one. Words, or characters where the
/// language has no spaces. 0 is perfect; it can exceed 1 when the model
/// transcribed far more than was said.
export function errorRate(hypothesis: string, reference: string, lang: string): number | null {
  const ref = normalize(reference);
  if (ref === "") return null;
  const hyp = normalize(hypothesis);
  const split = (s: string) => (isUnsegmented(lang) ? [...s.replace(/ /g, "")] : s === "" ? [] : s.split(" "));
  const refTokens = split(ref);
  return editDistance(split(hyp), refTokens) / refTokens.length;
}

/// Share of required terms present in the translation. A term written `a|b`
/// is satisfied by either. Matching is on normalized text and by substring, so
/// an inflected form that keeps the stem still counts and a paraphrase does
/// not: for a name or a book of the Bible that is the point.
export function termRecall(hypothesis: string, terms: readonly string[] | undefined): number | null {
  const wanted = (terms ?? []).map((t) => t.split("|").map(normalize).filter(Boolean)).filter((t) => t.length > 0);
  if (wanted.length === 0) return null;
  const hyp = normalize(hypothesis);
  const found = wanted.filter((alternatives) => alternatives.some((alt) => hyp.includes(alt))).length;
  return found / wanted.length;
}

export function lengthRatio(hypothesis: string, reference: string): number | null {
  const ref = normalize(reference).length;
  return ref === 0 ? null : normalize(hypothesis).length / ref;
}
