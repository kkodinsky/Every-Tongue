/// Command line for the translation benchmark. `npm run bench -- help`.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GEMINI_TARGETS, geminiTargetName, isGeminiTarget } from "../web/src/lib/geminiLive";
import { allowlistedGeminiLiveModel, GEMINI_LIVE_MODELS } from "../web/src/lib/geminiModels";
import { caseSeconds, loadCaseAudio, loadCorpus } from "./corpus";
import type { Engine } from "./engines/engine";
import { FakeEngine } from "./engines/fake";
import { AzureSpeechEngine } from "./engines/azureSpeech";
import { GeminiLiveEngine } from "./engines/geminiLive";
import { OpenAiRealtimeEngine } from "./engines/openaiRealtime";
import { buildLeaderboard, loadRun, renderLeaderboard } from "./leaderboard";
import { buildFleursCorpus } from "./fleurs";
import { runChecks } from "./metrics/checks";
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
        [--systems gemini,openai,azure|all|fake] [--models all|id,id]
        [--trials 2] [--glossary FILE] [--concurrency 3] [--budget 10]
        [--limit N] [--attempts 3] [--no-audio] [--judge provider:model]
        [--redo-interrupted]
      Translate every recording with every system, in real time, then score,
      report and rank. --systems defaults to gemini; "all" is every system
      whose key is set. --models and --glossary apply to gemini. Resumable:
      run it again with the same --out to finish, or to add a system, a model
      or a language. Costs money; prints an estimate and stops if it is over
      --budget (US dollars; the judge and retried sessions are extra).
      --redo-interrupted also replaces translations whose session the server
      hung up on.

  npm run bench -- score RUNDIR [--judge provider:model] [--controls 12] [--corpus DIR,...]
      Score again from the records on disk. Free without a judge.
      Judges: anthropic:claude-opus-5-5, or gemini:<a current Gemini text model>.

  npm run bench -- report RUNDIR
      Rewrite report.md from the last scoring.

  npm run bench -- leaderboard RUNDIR [RUNDIR...] [--out FILE]
      Rank every system in one or more scored run directories that used the
      same recordings. Writes leaderboard.md and leaderboard.json. Free.

  npm run bench -- systems
      The systems that can be benchmarked, and whether each one's key is set.

  npm run bench -- models
      The live translate models the console allows, which is what "all" means.

Keys come from the environment or server/.env.local: GEMINI_API_KEY (gemini,
and a gemini: judge), OPENAI_API_KEY (openai), AZURE_SPEECH_KEY and
AZURE_SPEECH_REGION (azure), ANTHROPIC_API_KEY (an anthropic: judge).`;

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

/// The systems that can be put on a leaderboard, and the keys each needs.
const SYSTEMS: Record<string, { keys: string[]; what: string }> = {
  gemini: { keys: ["GEMINI_API_KEY"], what: "Gemini Live translate, every model the console allows" },
  openai: { keys: ["OPENAI_API_KEY"], what: "OpenAI gpt-realtime-translate" },
  azure: { keys: ["AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION"], what: "Azure AI Speech translation (text)" },
};
const ALIASES: Record<string, string> = { "gemini-live": "gemini", "openai-realtime": "openai", "azure-speech": "azure" };
const missingKeys = (system: string) => SYSTEMS[system]!.keys.filter((key) => !process.env[key]);

function enginesFor(args: Args, corpora: readonly LoadedCorpus[]): Engine[] {
  // --engine is the name this option had when Gemini was the only system.
  const asked = list(args, "systems").length > 0 ? list(args, "systems") : list(args, "engine");
  let names = (asked.length > 0 ? asked : ["gemini"]).map((name) => ALIASES[name] ?? name);
  if (names.includes("fake")) {
    if (names.length > 1) throw new Error("--systems fake stands in for the real ones and cannot be mixed with them");
    const known_ = corpora.flatMap((corpus) =>
      corpus.manifest.cases.map((c) => ({ samples: loadCaseAudio(corpus, c), transcript: c.transcript, references: c.references })),
    );
    return [new FakeEngine(known_, 0.9), new FakeEngine(known_, 0.6)];
  }
  if (names.includes("all")) {
    names = Object.keys(SYSTEMS).filter((system) => missingKeys(system).length === 0);
    const skipped = Object.keys(SYSTEMS).filter((system) => !names.includes(system));
    for (const system of skipped) console.log(`Skipping ${system}: ${missingKeys(system).join(" and ")} not set.`);
    if (names.length === 0) throw new Error("no system has its key set. See: npm run bench -- systems");
  }
  const engines: Engine[] = [];
  for (const name of [...new Set(names)]) {
    if (!SYSTEMS[name]) throw new Error(`unknown system "${name}": ${Object.keys(SYSTEMS).join(", ")}, all or fake`);
    const missing = missingKeys(name);
    if (missing.length > 0) throw new Error(`${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set (environment or server/.env.local), needed for ${name}`);
    if (name === "gemini") {
      const apiKey = process.env.GEMINI_API_KEY!;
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
      engines.push(...models.map((model) => new GeminiLiveEngine({ apiKey, model, glossary })));
    } else if (name === "openai") {
      engines.push(new OpenAiRealtimeEngine({ apiKey: process.env.OPENAI_API_KEY! }));
    } else {
      engines.push(new AzureSpeechEngine({ key: process.env.AZURE_SPEECH_KEY!, region: process.env.AZURE_SPEECH_REGION! }));
    }
  }
  return engines;
}

function writeLeaderboard(runDirs: readonly string[], outFile?: string): void {
  const board = buildLeaderboard(runDirs.map(loadRun));
  // --out names the pair of files, with or without either extension.
  const stem = resolve(outFile ?? join(runDirs[0]!, "leaderboard")).replace(/\.(md|json)$/i, "");
  const path = `${stem}.md`;
  const rendered = renderLeaderboard(board);
  writeFileSync(path, rendered);
  writeFileSync(`${stem}.json`, JSON.stringify(board, null, 2));
  console.log(`\n${rendered}\n\nLeaderboard: ${path}`);
}

async function commandRun(args: Args): Promise<void> {
  known(args, [
    "corpus", "to", "out", "models", "trials", "glossary", "concurrency", "budget", "limit", "attempts",
    "no-audio", "redo-interrupted", "engine", "systems", "judge", "controls", "seed",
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

  const engines = enginesFor(args, corpora);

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
  writeLeaderboard([runDir]);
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
      // A reference is a correct translation, so it has to pass the checks
      // written for its own recording. One that does not means the term is
      // spelled in a form the matching cannot find, and every model would be
      // failed for it.
      for (const c of corpus.manifest.cases) {
        for (const [code, reference] of Object.entries(c.references)) {
          const own = runChecks({ output: reference, target: code, transcript: c.transcript, sourceLang: c.sourceLang, reference, terms: c.terms?.[code], forbidden: c.forbidden?.[code] });
          if (own.terms === false) console.log(`  WARNING ${c.id}: the ${code} reference does not contain every required term. Write the stem it shares with the inflected form.`);
          if (own.forbidden === false) console.log(`  WARNING ${c.id}: the ${code} reference contains a forbidden term.`);
        }
      }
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
  if (command === "systems") {
    for (const [name, system] of Object.entries(SYSTEMS)) {
      const missing = missingKeys(name);
      console.log(`${name.padEnd(8)} ${system.what}. ${missing.length === 0 ? "Key set." : `Needs ${missing.join(" and ")}.`}`);
    }
    return;
  }
  if (command === "leaderboard") {
    known(args, ["out"]);
    const dirs = args.positional.slice(1).map((dir) => resolve(dir));
    if (dirs.length === 0) throw new Error("leaderboard needs one or more run directories");
    return writeLeaderboard(dirs, text(args, "out"));
  }
  if (command === "models") {
    for (const model of GEMINI_LIVE_MODELS) console.log(`${model.id}  (${model.label})`);
    return;
  }
  if (command === "score" || command === "report") {
    known(args, command === "score" ? ["judge", "controls", "corpus"] : ["corpus"]);
    const runDir = args.positional[1];
    if (!runDir) throw new Error(`${command} needs a run directory`);
    const corpora = corporaFor(resolve(runDir), args);
    if (command === "score") {
      await scoreAndReport(resolve(runDir), corpora, args);
      // A leaderboard beside old scores would be quietly out of date.
      return writeLeaderboard([resolve(runDir)]);
    }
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
