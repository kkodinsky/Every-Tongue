import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadCaseAudio, loadCorpus } from "./corpus";
import type { Engine } from "./engines/engine";
import { FakeEngine } from "./engines/fake";
import { buildLeaderboard, loadRun, renderLeaderboard } from "./leaderboard";
import { readRecords, run, type RunOptions } from "./run";
import { readScores, score } from "./score";
import { writeCorpus } from "./testing";
import { BENCH_VERSION } from "./version";

const isTarget = (code: string) => ["en", "ru", "et"].includes(code);
const names = (code: string) => code;

function world(cases = 12) {
  const corpusDir = writeCorpus(cases);
  const corpus = loadCorpus(corpusDir, isTarget);
  const known = corpus.manifest.cases.map((c) => ({ samples: loadCaseAudio(corpus, c), transcript: c.transcript, references: c.references }));
  const options = (runDir: string, engines: Engine[], over: Partial<RunOptions> = {}): RunOptions => ({
    runDir, corpora: [corpus], engines, targets: ["en", "ru"], trials: 2, concurrency: 4, attempts: 1, budgetUsd: 10, keepAudio: false, seed: 1, ...over,
  });
  const dir = () => mkdtempSync(join(tmpdir(), "bench-board-"));
  return { corpus, corpusDir, known, options, dir };
}

/// A fake that, like a real product, does not offer every language.
function onlyInto(engine: FakeEngine, name: string, targets: string[]): Engine {
  Object.defineProperty(engine, "variant", { value: name });
  engine.supports = (_source: string, target: string) => targets.includes(target);
  return engine;
}

describe("leaderboard", () => {
  it("ranks a clearly better system first and says why", async () => {
    const { corpus, known, options, dir } = world();
    const runDir = dir();
    await run(options(runDir, [new FakeEngine(known, 0.6), new FakeEngine(known, 0.95)]));
    await score({ runDir, corpora: [corpus], languageName: names });
    const board = buildLeaderboard([loadRun(runDir)]);

    expect(board.version).toBe(BENCH_VERSION);
    expect(board.corpora).toEqual([{ name: "test-corpus", hash: corpus.hash, cases: 12 }]);
    expect(board.tables.map((t) => t.pair)).toEqual(["et→en", "et→ru", "all"]);
    for (const table of board.tables) {
      expect(table.rows.map((r) => r.variant)).toEqual(["fake-95", "fake-60"]);
      expect(table.rows.map((r) => [r.rankLow, r.rankHigh])).toEqual([[1, 1], [2, 2]]);
      expect(table.rows[0]!.score!.mean).toBeGreaterThan(table.rows[1]!.score!.mean);
      expect(table.rows[0]!.system).toBe("fake");
    }
    const text = renderLeaderboard(board);
    expect(text).toContain("# Live translation leaderboard");
    expect(text).toContain("| 1 | fake-95 | 12 |");
    expect(text).toContain("| 2 | fake-60 | 12 |");
    expect(text).not.toContain("Meaning (judge)");
  });

  it("gives two systems it cannot tell apart the same rank range", async () => {
    const { corpus, known, options, dir } = world();
    const runDir = dir();
    const twin = new FakeEngine(known, 0.8);
    Object.defineProperty(twin, "variant", { value: "fake-80-twin" });
    await run(options(runDir, [new FakeEngine(known, 0.8), twin]));
    await score({ runDir, corpora: [corpus], languageName: names });
    const board = buildLeaderboard([loadRun(runDir)]);
    for (const row of board.tables.at(-1)!.rows) expect([row.rankLow, row.rankHigh]).toEqual([1, 2]);
    expect(renderLeaderboard(board)).toContain("| 1–2 |");
  });

  it("says a tie is all a tiny test can show", async () => {
    const { corpus, known, options, dir } = world(3);
    const runDir = dir();
    await run(options(runDir, [new FakeEngine(known, 0.5), new FakeEngine(known, 0.95)]));
    await score({ runDir, corpora: [corpus], languageName: names });
    const board = buildLeaderboard([loadRun(runDir)]);
    expect(board.tables[0]!.rows.every((r) => r.rankLow === 1 && r.rankHigh === 2)).toBe(true);
    expect(renderLeaderboard(board)).toContain("Every rank here is a tie.");
  });

  it("merges systems run separately on the same recordings", async () => {
    const { corpus, known, options, dir } = world();
    const first = dir();
    const second = dir();
    await run(options(first, [new FakeEngine(known, 0.95)]));
    await run(options(second, [new FakeEngine(known, 0.6)]));
    await score({ runDir: first, corpora: [corpus], languageName: names });
    await score({ runDir: second, corpora: [corpus], languageName: names });
    const board = buildLeaderboard([loadRun(first), loadRun(second)]);
    expect(board.tables[0]!.rows.map((r) => r.variant)).toEqual(["fake-95", "fake-60"]);
    expect(board.tables[0]!.rows[0]!.rankHigh).toBe(1);
  });

  it("scores every system in a table on the same recordings", async () => {
    const { corpus, known, options, dir } = world();
    const whole = dir();
    const part = dir();
    await run(options(whole, [new FakeEngine(known, 0.95)]));
    const three = { ...corpus, manifest: { ...corpus.manifest, cases: corpus.manifest.cases.slice(0, 3) } };
    await run(options(part, [new FakeEngine(known, 0.6)], { corpora: [three], targets: ["en"] }));
    await score({ runDir: whole, corpora: [corpus], languageName: names });
    await score({ runDir: part, corpora: [corpus], languageName: names });
    const board = buildLeaderboard([loadRun(whole), loadRun(part)]);
    const en = board.tables.find((t) => t.pair === "et→en")!;
    expect(en.rows.map((r) => r.recordings)).toEqual([3, 3]);
    expect(en.leftOut).toBe(9);
    const ru = board.tables.find((t) => t.pair === "et→ru")!;
    expect(ru.rows.map((r) => r.variant)).toEqual(["fake-95"]);
    // It can translate into Russian; nobody asked it to.
    expect(ru.notRun).toEqual(["fake-60"]);
    expect(ru.notOffered).toEqual([]);
    const text = renderLeaderboard(board);
    expect(text).toContain("9 recording(s) that not every system here was run on are left out");
    expect(text).toContain("Not run on this pair: fake-60.");
  });

  it("has nothing to rank systems that share no recording on", async () => {
    const { corpus, known, options, dir } = world();
    const first = dir();
    const second = dir();
    const half = (from: number, to: number) => ({ ...corpus, manifest: { ...corpus.manifest, cases: corpus.manifest.cases.slice(from, to) } });
    await run(options(first, [new FakeEngine(known, 0.95)], { corpora: [half(0, 6)] }));
    await run(options(second, [new FakeEngine(known, 0.6)], { corpora: [half(6, 12)] }));
    await score({ runDir: first, corpora: [corpus], languageName: names });
    await score({ runDir: second, corpora: [corpus], languageName: names });
    const board = buildLeaderboard([loadRun(first), loadRun(second)]);
    expect(board.tables.map((t) => t.pair)).toEqual(["et→en", "et→ru"]);
    expect(board.tables[0]!.rows).toEqual([]);
    expect(board.tables[0]!.disjoint).toEqual(["fake-60", "fake-95"]);
    expect(board.tables[0]!.notRun).toEqual([]);
    const text = renderLeaderboard(board);
    expect(text).toContain("there is nothing to rank them on");
    expect(text).not.toContain("Not run on this pair");
    expect(text).toContain("the systems share no recording");
  });

  it("counts a directory named twice once, and reports what the table across languages left out", async () => {
    const { corpus, known, options, dir } = world();
    const whole = dir();
    const part = dir();
    await run(options(whole, [new FakeEngine(known, 0.95)]));
    await run(options(part, [new FakeEngine(known, 0.6)], { targets: ["en"] }));
    const three = { ...corpus, manifest: { ...corpus.manifest, cases: corpus.manifest.cases.slice(0, 3) } };
    await run(options(part, [new FakeEngine(known, 0.6)], { corpora: [three], targets: ["ru"] }));
    await score({ runDir: whole, corpora: [corpus], languageName: names });
    await score({ runDir: part, corpora: [corpus], languageName: names });
    const once = buildLeaderboard([loadRun(whole), loadRun(part)]);
    const twice = buildLeaderboard([loadRun(whole), loadRun(part), loadRun(whole)]);
    expect(twice.tables[0]!.rows.map((r) => r.translations)).toEqual(once.tables[0]!.rows.map((r) => r.translations));
    const all = once.tables.find((t) => t.pair === "all")!;
    expect(all.leftOut).toBe(9);
    expect(renderLeaderboard(once)).toContain("9 recording-and-language combination(s)");
  });

  it("refuses one system split over two directories", async () => {
    const { corpus, known, options, dir } = world(2);
    const first = dir();
    const second = dir();
    await run(options(first, [new FakeEngine(known, 0.9)], { trials: 1 }));
    await run(options(second, [new FakeEngine(known, 0.9)], { trials: 2 }));
    await score({ runDir: first, corpora: [corpus], languageName: names });
    await score({ runDir: second, corpora: [corpus], languageName: names });
    expect(() => buildLeaderboard([loadRun(first), loadRun(second)])).toThrow(/fake-90 is in both/);
  });

  it("says when systems had different numbers of trials", async () => {
    const { corpus, known, options, dir } = world(6);
    const first = dir();
    const second = dir();
    await run(options(first, [new FakeEngine(known, 0.9)], { trials: 1 }));
    await run(options(second, [new FakeEngine(known, 0.6)], { trials: 3 }));
    await score({ runDir: first, corpora: [corpus], languageName: names });
    await score({ runDir: second, corpora: [corpus], languageName: names });
    const board = buildLeaderboard([loadRun(first), loadRun(second)]);
    expect(board.tables[0]!.trials).toEqual({ "fake-90": 1, "fake-60": 3 });
    expect(renderLeaderboard(board)).toContain("not given the same number of trials");
  });

  it("does not run or rank a system on a language it does not offer, and drops the overall table", async () => {
    const { corpus, known, options, dir } = world();
    const runDir = dir();
    const lines: string[] = [];
    const result = await run(options(runDir, [new FakeEngine(known, 0.9), onlyInto(new FakeEngine(known, 0.8), "english-only", ["en"])], { log: (l) => lines.push(l) }));
    // 12 recordings × 2 trials: two targets for one system, one for the other.
    expect(result.planned).toBe(72);
    expect(lines.some((l) => l.includes("english-only does not translate et→ru"))).toBe(true);
    expect(readRecords(runDir).some((r) => r.variant === "english-only" && r.target === "ru")).toBe(false);
    const manifest = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(manifest.invocations[0].variants.find((v: any) => v.variant === "english-only").unsupported).toEqual(["et→ru"]);

    await score({ runDir, corpora: [corpus], languageName: names });
    const board = buildLeaderboard([loadRun(runDir)]);
    expect(board.tables.map((t) => t.pair)).toEqual(["et→en", "et→ru"]);
    expect(board.tables[1]!.rows.map((r) => r.variant)).toEqual(["fake-90"]);
    expect(board.tables[1]!.notOffered).toEqual(["english-only"]);
    expect(board.tables[1]!.notRun).toEqual([]);
    expect(board.noOverall).toContain("english-only was not run on every pair");
    const text = renderLeaderboard(board);
    expect(text).toContain("Not offered for this pair: english-only.");
    expect(text).toContain("There is no table across all languages");
  });

  it("refuses to run when no system offers any of the languages", async () => {
    const { known, options, dir } = world(2);
    await expect(run(options(dir(), [onlyInto(new FakeEngine(known, 0.9), "estonian-only", ["et"])]))).rejects.toThrow(/no engine given supports/);
  });

  it("refuses scores from another version of the benchmark", async () => {
    const { corpus, known, options, dir } = world(2);
    const runDir = dir();
    await run(options(runDir, [new FakeEngine(known, 0.9)]));
    await score({ runDir, corpora: [corpus], languageName: names });
    const path = join(runDir, "summary.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), version: "1.0" }));
    expect(() => buildLeaderboard([loadRun(runDir)])).toThrow(/Score it again/);
  });

  it("refuses to set side by side runs whose corpus differs", async () => {
    const { corpus, corpusDir, known, options, dir } = world(2);
    const first = dir();
    const second = dir();
    await run(options(first, [new FakeEngine(known, 0.9)]));
    await score({ runDir: first, corpora: [corpus], languageName: names });
    // The same recordings, with a reference rewritten in between.
    const manifestPath = join(corpusDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.cases[0].references.en = "something else entirely was said here today";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const changed = loadCorpus(corpusDir, isTarget);
    await run(options(second, [new FakeEngine(known, 0.6)], { corpora: [changed] }));
    await score({ runDir: second, corpora: [changed], languageName: names });
    expect(() => buildLeaderboard([loadRun(first), loadRun(second)])).toThrow(/is not the same in every run/);
  });

  it("counts a translation that failed a check as zero", async () => {
    const { corpus, corpusDir, known, options, dir } = world(6);
    const runDir = dir();
    await run(options(runDir, [new FakeEngine(known, 1)], { trials: 1 }));
    const clean = await score({ runDir, corpora: [corpus], languageName: names });
    expect(clean.groups.find((g) => g.pair === "et→en")!.metrics.score!.mean).toBe(100);
    expect(clean.groups.find((g) => g.pair === "et→en")!.metrics.pass!.mean).toBe(100);

    // Now the corpus says half the recordings must not contain a word they do.
    const manifestPath = join(corpusDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.cases.slice(0, 3).forEach((c: any) => (c.forbidden = { en: [c.references.en.split(" ")[1]] }));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const strict = await score({ runDir, corpora: [loadCorpus(corpusDir, isTarget)], languageName: names });
    const en = strict.groups.find((g) => g.pair === "et→en")!;
    expect(en.metrics.pass!.mean).toBe(50);
    expect(en.metrics.score!.mean).toBe(50);
    expect(en.metrics.chrf!.mean).toBe(100);
    expect(en.checks.forbidden).toEqual({ applied: 3, failed: 3 });
    expect(readScores(runDir).filter((s) => s.pass === 0)).toHaveLength(3);
  });
});
