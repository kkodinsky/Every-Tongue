/// Command line for the translation benchmark. `npm run bench -- help`.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GEMINI_TARGETS, geminiTargetName, isGeminiTarget } from "../web/src/lib/geminiLive";
import { allowlistedGeminiLiveModel, GEMINI_LIVE_MODELS } from "../web/src/lib/geminiModels";
import { caseSeconds, loadCaseAudio, loadCorpus } from "./corpus";
import type { Engine } from "./engines/engine";
import { FakeEngine } from "./engines/fake";
import { GeminiLiveEngine } from "./engines/geminiLive";
import { buildFleursCorpus } from "./fleurs";
import { judgeFromSpec } from "./judge/providers";
import { renderReport } from "./report";
import { readRecords, run } from "./run";
import { readScores, score, type Summary } from "./score";
import type { CorpusCase, LoadedCorpus } from "./types";

const HELP = `Translation benchmark. Run from server/.

  npm run bench -- corpus fleurs --source et --to en,ru [--count 50] [--split dev|test] [--out DIR]
      Download a public corpus: FLEURS sentences read aloud in the source
      language, with human references in each target. Default DIR is
      bench/corpus/fleurs-<source>.

  npm run bench -- corpus check DIR [DIR...]
      Validate a corpus you wrote: manifest, references, every recording.

  npm run bench -- run --corpus DIR[,DIR] --to en,ru [--out RUNDIR]
        [--models all|id,id] [--trials 2] [--glossary FILE] [--concurrency 3]
        [--budget 10] [--limit N] [--attempts 3] [--no-audio] [--engine fake]
        [--judge provider:model] [--redo-interrupted]
      Translate every recording with every model, in real time, then score and
      report. Resumable: run it again with the same --out to finish or to add
      a model, a language or a glossary variant. Costs money; prints an
      estimate and stops if it is over --budget (US dollars; the judge and
      retried sessions are extra). --redo-interrupted also replaces
      translations whose session the server hung up on.

  npm run bench -- score RUNDIR [--judge provider:model] [--controls 12] [--corpus DIR,...]
      Score again from the records on disk. Free without a judge.
      Judges: anthropic:claude-opus-5-5, or gemini:<a current Gemini text model>.

  npm run bench -- report RUNDIR
      Rewrite report.md from the last scoring.

  npm run bench -- models
      The live translate models the console allows, which is what "all" means.

Keys come from the environment or server/.env.local: GEMINI_API_KEY for the
models under test and a gemini: judge, ANTHROPIC_API_KEY for an anthropic: judge.`;

interface Args {
  positional: string[];
  flags: Map<string, string | true>;
}

const BOOLEAN_FLAGS = new Set(["no-audio", "redo-interrupted", "help"]);

function parseArgs(argv: readonly string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    if (eq >= 0) flags.set(name, arg.slice(eq + 1));
    else if (BOOLEAN_FLAGS.has(name)) flags.set(name, true);
    else {
      const value = argv[++i];
      if (value === undefined) throw new Error(`--${name} needs a value`);
      flags.set(name, value);
    }
  }
  return { positional, flags };
}

function text(args: Args, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function list(args: Args, name: string): string[] {
  return (text(args, name) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function whole(args: Args, name: string, fallback: number, min = 1): number {
  const raw = text(args, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`--${name} must be a whole number of at least ${min}`);
  return value;
}

function amount(args: Args, name: string, fallback: number): number {
  const raw = text(args, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} must be an amount in US dollars, for example --${name} 25`);
  return value;
}

function known(args: Args, allowed: readonly string[]): void {
  for (const name of args.flags.keys()) {
    if (!allowed.includes(name)) throw new Error(`unknown option --${name}. Try: npm run bench -- help`);
  }
}

function targets(args: Args): string[] {
  const codes = list(args, "to");
  if (codes.length === 0) throw new Error("--to is required: target languages, for example --to en,ru");
  for (const code of codes) {
    if (!isGeminiTarget(code)) {
      throw new Error(`"${code}" is not a language the console translates into (${GEMINI_TARGETS.map((l) => l.code).join(", ")})`);
    }
  }
  return codes;
}

function loadEnv(): void {
  const path = resolve(".env.local");
  if (existsSync(path)) process.loadEnvFile(path);
}

function gitCommit(): string | null {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() !== "";
    return dirty ? `${sha}+uncommitted` : sha;
  } catch {
    return null;
  }
}

function corporaFor(runDir: string, args: Args): LoadedCorpus[] {
  let dirs = list(args, "corpus");
  if (dirs.length === 0) {
    // The run wrote down where its corpora were; scoring needs their references.
    const manifestPath = join(runDir, "run.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { invocations?: { corpora?: { dir?: string }[] }[] };
      dirs = [...new Set((manifest.invocations ?? []).flatMap((i) => i.corpora ?? []).map((c) => c.dir).filter((d): d is string => !!d))];
    }
  }
  if (dirs.length === 0) throw new Error("--corpus is required: the corpus directories this run used");
  return dirs.map((dir) => loadCorpus(dir, isGeminiTarget));
}

async function scoreAndReport(runDir: string, corpora: LoadedCorpus[], args: Args): Promise<Summary> {
  const judgeSpec = text(args, "judge");
  const summary = await score({
    runDir,
    corpora,
    judge: judgeSpec ? judgeFromSpec(judgeSpec) : null,
    controls: whole(args, "controls", 12, 0),
    languageName: geminiTargetName,
    log: console.log,
  });
  writeReport(runDir, corpora, summary);
  return summary;
}

function writeReport(runDir: string, corpora: LoadedCorpus[], summary: Summary): void {
  const cases = new Map<string, CorpusCase>();
  for (const corpus of corpora) for (const c of corpus.manifest.cases) cases.set(`${corpus.manifest.name}/${c.id}`, c);
  const report = renderReport({ summary, scores: readScores(runDir), records: readRecords(runDir), cases, runDir });
  const path = join(runDir, "report.md");
  writeFileSync(path, report);
  console.log(`\n${report}\n\nReport: ${resolve(path)}`);
}

async function commandRun(args: Args): Promise<void> {
  known(args, [
    "corpus", "to", "out", "models", "trials", "glossary", "concurrency", "budget", "limit", "attempts",
    "no-audio", "redo-interrupted", "engine", "judge", "controls", "seed",
  ]);
  const dirs = list(args, "corpus");
  if (dirs.length === 0) throw new Error("--corpus is required: one or more corpus directories");
  const limit = whole(args, "limit", 0);
  // --limit narrows what is RUN. Scoring afterwards reads the whole corpus, so
  // a directory that already holds more than the limit still scores.
  const corpora = dirs
    .map((dir) => loadCorpus(dir, isGeminiTarget))
    .map((corpus) => (limit > 0 ? { ...corpus, manifest: { ...corpus.manifest, cases: corpus.manifest.cases.slice(0, limit) } } : corpus));
  const to = targets(args);
  const judgeSpec = text(args, "judge");
  // One small request to the judge before any money is spent on translating:
  // a wrong model id or a missing key is found now, not an hour from now.
  if (judgeSpec) {
    const provider = judgeFromSpec(judgeSpec);
    try {
      await provider.complete('Reply with the JSON object {"ok": true} and nothing else.', "ping");
    } catch (e) {
      throw new Error(`the judge ${provider.id} is not usable: ${(e as Error).message}`);
    }
  }

  const engineName = text(args, "engine") ?? "gemini-live";
  let engines: Engine[];
  if (engineName === "fake") {
    const known_ = corpora.flatMap((corpus) =>
      corpus.manifest.cases.map((c) => ({ samples: loadCaseAudio(corpus, c), transcript: c.transcript, references: c.references })),
    );
    engines = [new FakeEngine(known_, 0.9), new FakeEngine(known_, 0.6)];
  } else if (engineName === "gemini-live") {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY is not set (environment or server/.env.local)");
    const wanted = list(args, "models");
    const models =
      wanted.length === 0 || wanted.includes("all")
        ? GEMINI_LIVE_MODELS.map((m) => m.id)
        : wanted.map((raw) => {
            const id = allowlistedGeminiLiveModel(raw);
            if (!id) throw new Error(`"${raw}" is not a model the console allows. Add it to web/src/lib/geminiModels.ts first, or see: npm run bench -- models`);
            return id;
          });
    const glossaryFile = text(args, "glossary");
    const glossary = glossaryFile ? readFileSync(glossaryFile, "utf8") : null;
    engines = models.map((model) => new GeminiLiveEngine({ apiKey, model, glossary }));
  } else {
    throw new Error(`unknown --engine "${engineName}": gemini-live or fake`);
  }

  const runDir = resolve(text(args, "out") ?? join("bench", "results", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)));
  console.log(`Run directory: ${runDir}`);
  const result = await run({
    runDir,
    corpora,
    engines,
    targets: to,
    trials: whole(args, "trials", 2),
    concurrency: whole(args, "concurrency", 3),
    attempts: whole(args, "attempts", 3),
    budgetUsd: amount(args, "budget", 10),
    keepAudio: args.flags.get("no-audio") !== true,
    redoInterrupted: args.flags.get("redo-interrupted") === true,
    seed: whole(args, "seed", 1, 0),
    meta: { commit: gitCommit(), argv: process.argv.slice(2).join(" ") },
    log: console.log,
  });
  console.log(`\n${result.ok} translated, ${result.failed} failed, ${result.alreadyDone} were already done.`);
  // Every corpus this directory has ever been run with, whole: an earlier
  // invocation may have covered more cases, or another corpus, than this one.
  await scoreAndReport(runDir, corporaFor(runDir, { positional: [], flags: new Map() }), args);
  if (result.failed > 0) {
    console.log(`\n${result.failed} session(s) could not run. Run the same command with --out ${runDir} to retry only those.`);
    process.exitCode = 1;
  }
}

async function commandCorpus(args: Args): Promise<void> {
  const [, action, ...rest] = args.positional;
  if (action === "check") {
    known(args, []);
    if (rest.length === 0) throw new Error("corpus check needs a directory");
    for (const dir of rest) {
      const corpus = loadCorpus(dir, isGeminiTarget);
      let seconds = 0;
      const pairs = new Map<string, number>();
      for (const c of corpus.manifest.cases) {
        seconds += caseSeconds(loadCaseAudio(corpus, c));
        for (const code of Object.keys(c.references)) pairs.set(`${c.sourceLang}→${code}`, (pairs.get(`${c.sourceLang}→${code}`) ?? 0) + 1);
      }
      const noReference = corpus.manifest.cases.filter((c) => Object.keys(c.references).length === 0).length;
      console.log(
        `${corpus.manifest.name}: ok. ${corpus.manifest.cases.length} recordings, ${(seconds / 60).toFixed(1)} min, hash ${corpus.hash}.` +
          `\n  References: ${[...pairs].map(([pair, n]) => `${pair} ${n}`).join(", ") || "none"}` +
          (noReference > 0 ? `\n  ${noReference} recording(s) have no reference: they are judged against the transcript only.` : ""),
      );
    }
    return;
  }
  if (action === "fleurs") {
    known(args, ["source", "to", "count", "split", "out"]);
    const source = text(args, "source");
    if (!source || !isGeminiTarget(source)) throw new Error("--source is required: the language spoken, for example --source et");
    const split = text(args, "split") ?? "dev";
    if (split !== "dev" && split !== "test") throw new Error("--split is dev or test");
    const outDir = resolve(text(args, "out") ?? join("bench", "corpus", `fleurs-${source}`));
    const manifest = await buildFleursCorpus({ source, targets: targets(args), count: whole(args, "count", 50), split, outDir, log: console.log });
    console.log(`Wrote ${manifest.cases.length} recordings to ${outDir}`);
    return;
  }
  throw new Error("corpus takes: fleurs, or check");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const command = args.positional[0];
  if (!command || command === "help" || args.flags.has("help")) return void console.log(HELP);
  loadEnv();
  if (command === "run") return commandRun(args);
  if (command === "corpus") return commandCorpus(args);
  if (command === "models") {
    for (const model of GEMINI_LIVE_MODELS) console.log(`${model.id}  (${model.label})`);
    return;
  }
  if (command === "score" || command === "report") {
    known(args, command === "score" ? ["judge", "controls", "corpus"] : ["corpus"]);
    const runDir = args.positional[1];
    if (!runDir) throw new Error(`${command} needs a run directory`);
    const corpora = corporaFor(resolve(runDir), args);
    if (command === "score") return void (await scoreAndReport(resolve(runDir), corpora, args));
    const summaryPath = join(resolve(runDir), "summary.json");
    if (!existsSync(summaryPath)) throw new Error(`${runDir} has not been scored yet: npm run bench -- score ${runDir}`);
    return writeReport(resolve(runDir), corpora, JSON.parse(readFileSync(summaryPath, "utf8")) as Summary);
  }
  throw new Error(`unknown command "${command}". Try: npm run bench -- help`);
}

main().catch((e: unknown) => {
  console.error(`\nbench: ${(e as Error).message ?? e}`);
  process.exitCode = 1;
});
