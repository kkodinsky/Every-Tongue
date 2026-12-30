/// Builds a corpus from FLEURS (Conneau et al. 2022, CC BY 4.0): the same
/// sentences read aloud in 102 languages, with the text of each. A sentence
/// recorded in Estonian has its English and Russian text under the same id, so
/// the other languages' text serves as reference translations.
///
/// What it is good for: a public, repeatable baseline across many language
/// pairs, where a person wrote every reference. What it is not: church speech.
/// It is encyclopedia sentences read carefully into a good microphone, and a
/// model may have trained on it. A ranking here is a floor to check against a
/// corpus of real services (see README.md), not a substitute for one.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import type { CorpusCase, CorpusManifest } from "./types";

/// Console language code → FLEURS directory name.
export const FLEURS_CONFIG: Record<string, string> = {
  en: "en_us",
  ru: "ru_ru",
  uk: "uk_ua",
  et: "et_ee",
  lv: "lv_lv",
  lt: "lt_lt",
  de: "de_de",
  fi: "fi_fi",
  sv: "sv_se",
  no: "nb_no",
  da: "da_dk",
  es: "es_419",
  fr: "fr_fr",
  pt: "pt_br",
  it: "it_it",
  zh: "cmn_hans_cn",
  ja: "ja_jp",
  ko: "ko_kr",
  hi: "hi_in",
  id: "id_id",
  vi: "vi_vn",
};

const BASE = "https://huggingface.co/datasets/google/fleurs/resolve/main/data";

export interface FleursRow {
  id: string;
  file: string;
  text: string;
}

/// One split's index: id, file name, the sentence as written, then columns
/// this does not use. No header row. Several speakers read each sentence, so
/// an id appears more than once.
export function parseTsv(tsv: string): FleursRow[] {
  const rows: FleursRow[] = [];
  for (const line of tsv.split("\n")) {
    const columns = line.split("\t");
    if (columns.length < 3 || !columns[0] || !columns[1] || !columns[2]) continue;
    rows.push({ id: columns[0].trim(), file: columns[1].trim(), text: columns[2].trim() });
  }
  return rows;
}

/// Entries of a tar stream, in order. `wanted` decides from the name whether a
/// file's bytes are kept; returning from the consumer stops the read, which is
/// what lets a few recordings be taken from the front of a 200 MB archive
/// without downloading the rest.
export async function* tarEntries(
  stream: AsyncIterable<Uint8Array>,
  wanted: (name: string) => boolean,
): AsyncGenerator<{ name: string; data: Buffer }> {
  let buffer = Buffer.alloc(0);
  let header: { name: string; size: number; keep: boolean } | null = null;
  for await (const chunk of stream) {
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
    for (;;) {
      if (!header) {
        if (buffer.length < 512) break;
        const block = buffer.subarray(0, 512);
        buffer = buffer.subarray(512);
        if (block.every((byte) => byte === 0)) continue;
        const text = (from: number, length: number) => block.toString("utf8", from, from + length).replace(/\0.*$/s, "");
        const prefix = text(345, 155);
        const name = prefix ? `${prefix}/${text(0, 100)}` : text(0, 100);
        const size = parseInt(text(124, 12).trim() || "0", 8);
        const isFile = block[156] === 0 || block[156] === 0x30;
        header = { name, size: Number.isFinite(size) ? size : 0, keep: isFile && wanted(name) };
      }
      const padded = Math.ceil(header.size / 512) * 512;
      if (buffer.length < padded) break;
      const entry = header;
      const data = buffer.subarray(0, entry.size);
      buffer = buffer.subarray(padded);
      header = null;
      if (entry.keep) yield { name: entry.name, data: Buffer.from(data) };
    }
  }
}

export interface FleursOptions {
  source: string;
  targets: readonly string[];
  count: number;
  /// "dev" (about 400 sentences) or "test" (about 900). Not "train".
  split: "dev" | "test";
  outDir: string;
  fetcher?: typeof fetch;
  log?: (line: string) => void;
}

/// The cases a set of indexes supports: sentences present in the source and in
/// every target, one recording each, in the order the recordings appear in the
/// archive (so the download can stop early). Pure, for testing.
export function planCases(
  source: string,
  sourceRows: readonly FleursRow[],
  targetRows: Readonly<Record<string, readonly FleursRow[]>>,
): Map<string, CorpusCase> {
  const texts = new Map<string, Map<string, string>>();
  for (const [code, rows] of Object.entries(targetRows)) {
    const byId = new Map<string, string>();
    for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row.text);
    texts.set(code, byId);
  }
  const taken = new Set<string>();
  const byFile = new Map<string, CorpusCase>();
  for (const row of sourceRows) {
    if (taken.has(row.id)) continue;
    const references: Record<string, string> = {};
    let complete = true;
    for (const [code, byId] of texts) {
      const text = byId.get(row.id);
      if (!text) complete = false;
      else references[code] = text;
    }
    if (!complete) continue;
    taken.add(row.id);
    byFile.set(row.file, {
      id: `${source}-${row.id}`,
      audio: `audio/${row.file}`,
      sourceLang: source,
      transcript: row.text,
      references,
      tags: ["fleurs", "read-speech"],
    });
  }
  return byFile;
}

export async function buildFleursCorpus(options: FleursOptions): Promise<CorpusManifest> {
  const fetcher = options.fetcher ?? fetch;
  const log = options.log ?? (() => {});
  const config = (code: string) => {
    const name = FLEURS_CONFIG[code];
    if (!name) throw new Error(`FLEURS has no mapping for "${code}" here; known: ${Object.keys(FLEURS_CONFIG).join(", ")}`);
    return name;
  };
  const targets = options.targets.filter((code) => code !== options.source);
  if (targets.length === 0) throw new Error("give at least one target language other than the source");
  const index = async (code: string) => {
    const response = await fetcher(`${BASE}/${config(code)}/${options.split}.tsv`);
    if (!response.ok) throw new Error(`FLEURS index for ${code}: HTTP ${response.status}`);
    return parseTsv(await response.text());
  };

  log(`reading FLEURS ${options.split} indexes for ${[options.source, ...targets].join(", ")}`);
  const sourceRows = await index(options.source);
  const targetRows: Record<string, FleursRow[]> = {};
  for (const code of targets) targetRows[code] = await index(code);
  const plan = planCases(options.source, sourceRows, targetRows);
  if (plan.size === 0) throw new Error("no sentence is present in every language asked for");
  const count = Math.min(options.count, plan.size);
  if (count < options.count) log(`only ${plan.size} sentences exist in all of these languages; taking ${count}`);

  mkdirSync(join(options.outDir, "audio"), { recursive: true });
  const response = await fetcher(`${BASE}/${config(options.source)}/audio/${options.split}.tar.gz`);
  if (!response.ok || !response.body) throw new Error(`FLEURS audio for ${options.source}: HTTP ${response.status}`);
  const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
  const archive = body.pipe(createGunzip());
  const baseName = (name: string) => name.slice(name.lastIndexOf("/") + 1);
  const cases: CorpusCase[] = [];
  for await (const entry of tarEntries(archive, (name) => plan.has(baseName(name)))) {
    const file = baseName(entry.name);
    writeFileSync(join(options.outDir, "audio", file), entry.data);
    cases.push(plan.get(file)!);
    if (cases.length % 10 === 0) log(`${cases.length}/${count} recordings`);
    if (cases.length >= count) break;
  }
  // Enough has been read; drop the rest of the download.
  body.destroy();
  if (cases.length === 0) throw new Error("the audio archive held none of the indexed recordings");

  const manifest: CorpusManifest = {
    name: `fleurs-${options.source}`,
    description: `FLEURS ${options.split} split, ${cases.length} ${options.source} recordings with references in ${targets.join(", ")}. Read speech, encyclopedia sentences.`,
    source: "https://huggingface.co/datasets/google/fleurs",
    license: "CC BY 4.0 (Conneau et al., FLEURS, 2022)",
    cases,
  };
  writeFileSync(join(options.outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
