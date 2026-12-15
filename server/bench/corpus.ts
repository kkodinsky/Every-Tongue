/// Loading and checking a corpus: a directory holding `manifest.json` and the
/// recordings it names.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { decodeWav, INPUT_RATE, toInputRate } from "./audio";
import type { CorpusCase, CorpusManifest, LoadedCorpus } from "./types";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/// Every problem in a manifest, not just the first: a corpus is edited by hand
/// and fixing it one error per run is how a typo survives to the report.
export function validateManifest(raw: unknown, isTarget: (code: string) => boolean): string[] {
  const problems: string[] = [];
  if (!isRecord(raw)) return ["manifest.json must be an object"];
  if (!isText(raw.name)) problems.push("name is missing");
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(String(raw.name ?? ""))) problems.push("name may only use letters, digits, . _ -");
  if (typeof raw.description !== "string") problems.push("description is missing");
  if (!Array.isArray(raw.cases) || raw.cases.length === 0) return [...problems, "cases is empty"];

  const seen = new Set<string>();
  raw.cases.forEach((entry: unknown, i: number) => {
    const at = `cases[${i}]`;
    if (!isRecord(entry)) return void problems.push(`${at} must be an object`);
    const id = isText(entry.id) ? entry.id : null;
    const where = id ? `case ${id}` : at;
    if (!id) problems.push(`${at}: id is missing`);
    else if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) problems.push(`${where}: id may only use letters, digits, . _ -`);
    else if (seen.has(id)) problems.push(`${where}: id is used twice`);
    if (id) seen.add(id);
    if (!isText(entry.audio)) problems.push(`${where}: audio is missing`);
    if (!isText(entry.sourceLang)) problems.push(`${where}: sourceLang is missing`);
    if (!isText(entry.transcript)) problems.push(`${where}: transcript is missing`);
    if (!isRecord(entry.references)) problems.push(`${where}: references must be an object (it may be empty)`);
    else {
      for (const [code, text] of Object.entries(entry.references)) {
        if (!isTarget(code)) problems.push(`${where}: references.${code} is not a language the console translates into`);
        if (!isText(text)) problems.push(`${where}: references.${code} is empty`);
        if (code === entry.sourceLang) problems.push(`${where}: references.${code} is the source language`);
      }
    }
    if (entry.terms !== undefined) {
      if (!isRecord(entry.terms)) problems.push(`${where}: terms must be an object`);
      else {
        for (const [code, list] of Object.entries(entry.terms)) {
          if (!Array.isArray(list) || !list.every(isText)) problems.push(`${where}: terms.${code} must be a list of words`);
        }
      }
    }
    if (entry.forbidden !== undefined) {
      if (!isRecord(entry.forbidden)) problems.push(`${where}: forbidden must be an object`);
      else {
        for (const [code, list] of Object.entries(entry.forbidden)) {
          if (!Array.isArray(list) || !list.every(isText)) problems.push(`${where}: forbidden.${code} must be a list of words`);
        }
      }
    }
    if (entry.tags !== undefined && !(Array.isArray(entry.tags) && entry.tags.every(isText))) {
      problems.push(`${where}: tags must be a list of words`);
    }
  });
  return problems;
}

/// The recording for a case, as the 16 kHz mono samples the model is sent.
export function loadCaseAudio(corpus: LoadedCorpus, testCase: CorpusCase): Float32Array {
  const path = resolve(corpus.dir, testCase.audio);
  return toInputRate(decodeWav(readFileSync(path), testCase.audio));
}

/// Reads a corpus and refuses it unless every case is complete and every
/// recording decodes. A run that discovers a missing file forty minutes in has
/// already billed for the forty minutes.
export function loadCorpus(dir: string, isTarget: (code: string) => boolean): LoadedCorpus {
  const root = resolve(dir);
  const manifestPath = join(root, "manifest.json");
  if (!existsSync(manifestPath)) throw new Error(`${manifestPath} not found`);
  const text = readFileSync(manifestPath, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${manifestPath} is not valid JSON: ${(e as Error).message}`);
  }
  const problems = validateManifest(raw, isTarget);
  const manifest = raw as CorpusManifest;
  const hash = createHash("sha256").update(text);
  const audioHashes: Record<string, string> = {};

  if (problems.length === 0) {
    for (const testCase of manifest.cases) {
      const path = resolve(root, testCase.audio);
      if (path !== root && !path.startsWith(root + sep)) {
        problems.push(`case ${testCase.id}: audio must be inside the corpus directory`);
        continue;
      }
      if (!existsSync(path)) {
        problems.push(`case ${testCase.id}: ${testCase.audio} not found`);
        continue;
      }
      try {
        const bytes = readFileSync(path);
        const pcm = decodeWav(bytes, testCase.audio);
        if (pcm.samples.length < pcm.rate / 2) problems.push(`case ${testCase.id}: ${testCase.audio} is under half a second`);
        hash.update(testCase.id).update(bytes);
        audioHashes[testCase.id] = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      } catch (e) {
        problems.push(`case ${testCase.id}: ${(e as Error).message}`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`${manifestPath} has ${problems.length} problem(s):\n  - ${problems.join("\n  - ")}`);
  }
  return { dir: root, manifest, audioHashes, hash: hash.digest("hex").slice(0, 16) };
}

export function caseSeconds(samples: Float32Array): number {
  return samples.length / INPUT_RATE;
}
