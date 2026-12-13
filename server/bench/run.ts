/// Stage one: play every recording to every variant and write down what came
/// back. Nothing is scored here.
///
/// A run directory is append-only and resumable. Each finished translation is
/// one line of `records.jsonl`, written the moment it finishes; a run that is
/// interrupted, or that hit a bad hour at the vendor, is continued by running
/// the same command again, and only what is missing or failed is redone.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeWav } from "./audio";
import { caseSeconds, loadCaseAudio } from "./corpus";
import type { Engine } from "./engines/engine";
import { rng } from "./stats";
import type { CorpusCase, LoadedCorpus, RunRecord } from "./types";

export interface RunOptions {
  runDir: string;
  corpora: readonly LoadedCorpus[];
  engines: readonly Engine[];
  /// Target languages. A case is skipped for a target equal to its source.
  targets: readonly string[];
  /// Times each case is translated by each variant. A live model does not say
  /// the same thing twice; one trial cannot tell a difference from a mood.
  trials: number;
  /// Sessions open at once, across all variants.
  concurrency: number;
  /// Sessions to try for one translation before recording it as failed.
  attempts: number;
  /// Refuse to start if the estimate for what is left exceeds this.
  budgetUsd: number;
  keepAudio: boolean;
  /// Fixes the order translations are attempted in.
  seed: number;
  /// Details for run.json: git commit, command line.
  meta?: Record<string, unknown>;
  log?: (line: string) => void;
}

interface Task {
  key: string;
  engine: Engine;
  corpus: LoadedCorpus;
  testCase: CorpusCase;
  target: string;
  trial: number;
}

export function recordKey(variant: string, corpus: string, caseId: string, target: string, trial: number): string {
  return `${variant}|${corpus}/${caseId}|${target}|${trial}`;
}

export function readRecords(runDir: string): RunRecord[] {
  const path = join(runDir, "records.jsonl");
  if (!existsSync(path)) return [];
  // Later lines win: a translation that failed and was redone appears twice,
  // and the second is the one that counts.
  const byKey = new Map<string, RunRecord>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as RunRecord;
      byKey.set(record.key, record);
    } catch {
      // A line cut short by a crash mid-write. The translation it was for has
      // no complete record, so it is simply redone.
    }
  }
  return [...byKey.values()];
}

export interface RunSummary {
  planned: number;
  alreadyDone: number;
  ok: number;
  failed: number;
  estimateUsd: number;
}

export async function run(options: RunOptions): Promise<RunSummary> {
  const log = options.log ?? (() => {});
  const variants = options.engines.map((e) => e.variant);
  if (new Set(variants).size !== variants.length) throw new Error(`two engines share a variant name: ${variants.join(", ")}`);
  const names = options.corpora.map((c) => c.manifest.name);
  if (new Set(names).size !== names.length) throw new Error(`two corpora share a name: ${names.join(", ")}`);
  if (options.trials < 1 || options.concurrency < 1 || options.attempts < 1) {
    throw new Error("trials, concurrency and attempts must be at least 1");
  }

  mkdirSync(options.runDir, { recursive: true });
  const done = new Set(readRecords(options.runDir).filter((r) => r.status === "ok").map((r) => r.key));

  const tasks: Task[] = [];
  for (const corpus of options.corpora) {
    for (const testCase of corpus.manifest.cases) {
      for (const target of options.targets) {
        if (target === testCase.sourceLang) continue;
        for (const engine of options.engines) {
          for (let trial = 1; trial <= options.trials; trial++) {
            const key = recordKey(engine.variant, corpus.manifest.name, testCase.id, target, trial);
            tasks.push({ key, engine, corpus, testCase, target, trial });
          }
        }
      }
    }
  }
  if (tasks.length === 0) throw new Error("nothing to run: no case has a target language other than its own");
  const todo = tasks.filter((t) => !done.has(t.key));

  // Shuffled, so that whatever varies over the hour a run takes (the vendor's
  // load, the network) is spread across variants instead of landing on whichever
  // one happened to be listed last.
  const random = rng(options.seed);
  const order = todo.map((task) => ({ task, at: random() })).sort((a, b) => a.at - b.at).map((e) => e.task);

  const audio = new Map<string, Float32Array>();
  const samplesFor = (task: Task): Float32Array => {
    const id = `${task.corpus.manifest.name}/${task.testCase.id}`;
    let samples = audio.get(id);
    if (!samples) audio.set(id, (samples = loadCaseAudio(task.corpus, task.testCase)));
    return samples;
  };

  let estimateUsd = 0;
  let seconds = 0;
  for (const task of order) {
    const length = caseSeconds(samplesFor(task));
    seconds += length;
    estimateUsd += task.engine.estimateUsd(length);
  }

  const manifestPath = join(options.runDir, "run.json");
  const previous = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, "utf8")) as { invocations?: unknown[] }) : null;
  const invocation = {
    at: new Date().toISOString(),
    node: process.version,
    ...options.meta,
    corpora: options.corpora.map((c) => ({ name: c.manifest.name, dir: c.dir, hash: c.hash, cases: c.manifest.cases.length })),
    variants: options.engines.map((e) => ({ variant: e.variant, ...e.describe() })),
    targets: options.targets,
    trials: options.trials,
    seed: options.seed,
  };
  writeFileSync(manifestPath, JSON.stringify({ invocations: [...(previous?.invocations ?? []), invocation] }, null, 2));

  log(
    `${tasks.length} translations planned, ${tasks.length - todo.length} already done, ${todo.length} to run: ` +
      `${(seconds / 60).toFixed(1)} min of audio, about $${estimateUsd.toFixed(2)}, ` +
      `about ${Math.ceil(seconds / 60 / options.concurrency) + 1} min at ${options.concurrency} at a time.`,
  );
  if (estimateUsd > options.budgetUsd) {
    throw new Error(
      `estimated $${estimateUsd.toFixed(2)} is over the $${options.budgetUsd.toFixed(2)} budget. ` +
        `Raise --budget, or run less with --limit, --trials or --to.`,
    );
  }

  let ok = 0;
  let failed = 0;
  let next = 0;
  const recordsPath = join(options.runDir, "records.jsonl");
  const worker = async () => {
    for (;;) {
      const task = order[next++];
      if (!task) return;
      const samples = samplesFor(task);
      const startedAt = new Date().toISOString();
      const base = {
        key: task.key,
        variant: task.engine.variant,
        corpus: task.corpus.manifest.name,
        caseId: task.testCase.id,
        sourceLang: task.testCase.sourceLang,
        target: task.target,
        trial: task.trial,
        startedAt,
      };
      let record: RunRecord | null = null;
      let lastError = "";
      for (let attempt = 1; attempt <= options.attempts && !record; attempt++) {
        try {
          const result = await task.engine.translate({ samples, sourceLang: task.testCase.sourceLang, target: task.target });
          let audioFile: string | undefined;
          if (options.keepAudio && result.outputPcm.length > 0) {
            audioFile = join("audio", `${task.key.replace(/[^a-z0-9._-]+/gi, "_")}.wav`);
            mkdirSync(join(options.runDir, "audio"), { recursive: true });
            writeFileSync(join(options.runDir, audioFile), encodeWav(result.outputPcm, result.outputRate));
          }
          // A session that ran and said nothing is a RESULT, and a bad one: it
          // is what the room would have heard. Only a session that could not
          // run at all is a failure.
          record = {
            ...base,
            status: "ok",
            attempts: attempt,
            inputText: result.inputText,
            outputText: result.outputText,
            audioFile,
            timing: result.timing,
          };
        } catch (e) {
          lastError = (e as Error).message ?? String(e);
          if (attempt < options.attempts) await new Promise((r) => setTimeout(r, Math.min(8000, 1000 * attempt)));
        }
      }
      record ??= { ...base, status: "failed", attempts: options.attempts, error: lastError, inputText: "", outputText: "", timing: null };
      appendFileSync(recordsPath, `${JSON.stringify(record)}\n`);
      if (record.status === "ok") ok += 1;
      else failed += 1;
      log(
        `[${ok + failed}/${order.length}] ${record.status === "ok" ? "ok    " : "FAILED"} ${task.key}` +
          (record.status === "failed" ? `: ${lastError}` : record.outputText === "" ? " (no translation came back)" : ""),
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, order.length) }, worker));
  return { planned: tasks.length, alreadyDone: tasks.length - todo.length, ok, failed, estimateUsd };
}
