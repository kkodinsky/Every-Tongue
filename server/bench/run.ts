/// Stage one: play every recording to every variant and write down what came
/// back. Nothing is scored here.
///
/// A run directory is append-only and resumable. Each finished translation is
/// one line of `records.jsonl`, written the moment it finishes; a run that is
/// interrupted, or that hit a bad hour at the vendor, is continued by running
/// the same command again, and only what is missing or failed is redone.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeWav } from "./audio";
import { caseSeconds, loadCaseAudio } from "./corpus";
import type { Engine } from "./engines/engine";
import { rng } from "./stats";
import type { CorpusCase, LoadedCorpus, RunRecord } from "./types";
import { BENCH_VERSION } from "./version";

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
  /// Also redo translations whose session the server hung up on part-way. They
  /// are kept by default, as a room would have had to live with them; this is
  /// for when the hang-ups were the vendor's bad hour and not the model.
  redoInterrupted?: boolean;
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

/// The server closed the session, or it had to be reopened, while it ran.
export function wasInterrupted(record: RunRecord): boolean {
  return record.status === "ok" && !!record.timing && (record.timing.reconnects > 0 || record.timing.closes.length > 0);
}

export interface RunSummary {
  planned: number;
  alreadyDone: number;
  /// Earlier translations redone because their recording has changed since.
  stale: number;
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
  for (const [name, value] of [["trials", options.trials], ["concurrency", options.concurrency], ["attempts", options.attempts]] as const) {
    if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number of at least 1`);
  }

  const tasks: Task[] = [];
  /// variant → language pairs it cannot translate. Not run, and written down.
  const unsupported = new Map<string, Set<string>>();
  for (const corpus of options.corpora) {
    for (const testCase of corpus.manifest.cases) {
      for (const target of options.targets) {
        if (target === testCase.sourceLang) continue;
        for (const engine of options.engines) {
          if (!engine.supports(testCase.sourceLang, target)) {
            const pairs = unsupported.get(engine.variant) ?? new Set<string>();
            unsupported.set(engine.variant, pairs.add(`${testCase.sourceLang}→${target}`));
            continue;
          }
          for (let trial = 1; trial <= options.trials; trial++) {
            const key = recordKey(engine.variant, corpus.manifest.name, testCase.id, target, trial);
            tasks.push({ key, engine, corpus, testCase, target, trial });
          }
        }
      }
    }
  }
  for (const [variant, pairs] of unsupported) log(`${variant} does not translate ${[...pairs].sort().join(", ")}: not run, and shown as unsupported.`);
  if (tasks.length === 0) {
    throw new Error(
      unsupported.size > 0
        ? "nothing to run: no engine given supports any of these language pairs"
        : "nothing to run: no case has a target language other than its own",
    );
  }

  const earlier = new Map(readRecords(options.runDir).map((r) => [r.key, r]));
  let stale = 0;
  /// Done means: translated, from the recording the corpus holds now. A clip
  /// that was re-cut or replaced under the same id is a different input, and
  /// its old translation must not be scored as if it were of the new one.
  /// (A corrected transcript or reference needs no new translation: scoring
  /// always reads the corpus as it is now.)
  const todo = tasks.filter((task) => {
    const record = earlier.get(task.key);
    if (!record || record.status !== "ok") return true;
    if (record.audioHash !== task.corpus.audioHashes[task.testCase.id]) {
      stale += 1;
      return true;
    }
    return !!options.redoInterrupted && wasInterrupted(record);
  });
  if (stale > 0) log(`${stale} earlier translation(s) were of recordings that have since changed; redoing them.`);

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
  let sessionSeconds = 0;
  for (const task of order) {
    const length = caseSeconds(samplesFor(task));
    seconds += length;
    sessionSeconds += task.engine.sessionSeconds(length);
    estimateUsd += task.engine.estimateUsd(length);
  }
  // Before anything is written: a refused run leaves no trace in the directory.
  if (estimateUsd > options.budgetUsd) {
    throw new Error(
      `estimated $${estimateUsd.toFixed(2)} for ${todo.length} translation(s) is over the $${options.budgetUsd.toFixed(2)} budget. ` +
        `Raise --budget, or run less with --limit, --trials or --to.`,
    );
  }

  mkdirSync(options.runDir, { recursive: true });
  const manifestPath = join(options.runDir, "run.json");
  const previous = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, "utf8")) as { invocations?: unknown[] }) : null;
  const invocation = {
    at: new Date().toISOString(),
    version: BENCH_VERSION,
    node: process.version,
    ...options.meta,
    corpora: options.corpora.map((c) => ({ name: c.manifest.name, dir: c.dir, hash: c.hash, cases: c.manifest.cases.length })),
    variants: options.engines.map((e) => ({
      variant: e.variant,
      system: e.system,
      unsupported: [...(unsupported.get(e.variant) ?? [])].sort(),
      usdPerHour: Number(e.estimateUsd(3600).toFixed(2)),
      ...e.describe(),
    })),
    targets: options.targets,
    trials: options.trials,
    seed: options.seed,
  };
  writeFileSync(manifestPath, JSON.stringify({ invocations: [...(previous?.invocations ?? []), invocation] }, null, 2));

  log(
    `${tasks.length} translations planned, ${tasks.length - todo.length} already done, ${todo.length} to run: ` +
      `${(seconds / 60).toFixed(1)} min of audio, about $${estimateUsd.toFixed(2)} before any judge or retried session, ` +
      `about ${Math.ceil(sessionSeconds / 60 / options.concurrency)} min at ${options.concurrency} at a time.`,
  );

  let ok = 0;
  let failed = 0;
  let next = 0;
  const recordsPath = join(options.runDir, "records.jsonl");
  const worker = async () => {
    for (;;) {
      const task = order[next++];
      if (!task) return;
      const samples = samplesFor(task);
      const base = {
        key: task.key,
        variant: task.engine.variant,
        corpus: task.corpus.manifest.name,
        caseId: task.testCase.id,
        sourceLang: task.testCase.sourceLang,
        target: task.target,
        trial: task.trial,
        startedAt: new Date().toISOString(),
        audioHash: task.corpus.audioHashes[task.testCase.id]!,
      };
      let record: RunRecord | null = null;
      let lastError = "";
      for (let attempt = 1; attempt <= options.attempts && !record; attempt++) {
        try {
          const result = await task.engine.translate({ samples, sourceLang: task.testCase.sourceLang, target: task.target });
          let audioFile: string | undefined;
          if (options.keepAudio && result.outputPcm.length > 0) {
            // The hash keeps two keys that read alike once made safe for a
            // file name (or differ only by case, on macOS) in separate files.
            const tag = createHash("sha1").update(task.key).digest("hex").slice(0, 6);
            audioFile = join("audio", `${task.key.replace(/[^a-z0-9._-]+/gi, "_")}.${tag}.wav`);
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
      // A redo that could not run must not cost the translation it was meant
      // to improve on: an interrupted one that exists beats a failed one.
      const kept = earlier.get(task.key);
      const keepEarlier = record.status === "failed" && !!kept && kept.status === "ok" && kept.audioHash === base.audioHash;
      if (!keepEarlier) appendFileSync(recordsPath, `${JSON.stringify(record)}\n`);
      if (record.status === "ok") ok += 1;
      else failed += 1;
      const note =
        record.status === "failed"
          ? `: ${lastError}${keepEarlier ? " (the earlier translation is kept)" : ""}`
          : record.outputText === ""
            ? " (no translation came back)"
            : wasInterrupted(record)
              ? " (the server hung up part-way)"
              : "";
      log(`[${ok + failed}/${order.length}] ${record.status === "ok" ? "ok    " : "FAILED"} ${task.key}${note}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, order.length) }, worker));
  return { planned: tasks.length, alreadyDone: tasks.length - todo.length, stale, ok, failed, estimateUsd };
}
