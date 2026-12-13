import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadCaseAudio, loadCorpus } from "./corpus";
import type { Engine } from "./engines/engine";
import { FakeEngine } from "./engines/fake";
import type { JudgeProvider } from "./judge/judge";
import { chrfpp } from "./metrics/text";
import { renderReport } from "./report";
import { readRecords, run, type RunOptions } from "./run";
import { readScores, score } from "./score";
import { writeCorpus } from "./testing";
import type { CorpusCase, LoadedCorpus } from "./types";

const isTarget = (code: string) => ["en", "ru", "et"].includes(code);
const names = (code: string) => ({ en: "English", ru: "Russian", et: "Estonian" })[code] ?? code;

function setup(cases = 12) {
  const corpus = loadCorpus(writeCorpus(cases), isTarget);
  const known = corpus.manifest.cases.map((c) => ({ samples: loadCaseAudio(corpus, c), transcript: c.transcript, references: c.references }));
  const runDir = mkdtempSync(join(tmpdir(), "bench-run-"));
  const options = (engines: Engine[], over: Partial<RunOptions> = {}): RunOptions => ({
    runDir,
    corpora: [corpus],
    engines,
    targets: ["en", "ru"],
    trials: 2,
    concurrency: 4,
    attempts: 1,
    budgetUsd: 10,
    keepAudio: true,
    seed: 1,
    ...over,
  });
  return { corpus, known, runDir, options };
}

/// A judge that scores by overlap with the reference in its prompt. Crude, and
/// enough to behave like one: it ranks, and it passes the controls.
function overlapJudge(): JudgeProvider & { calls: number } {
  const provider = {
    id: "test:overlap",
    calls: 0,
    async complete(_system: string, user: string) {
      provider.calls += 1;
      const reference = /<reference_translation[^>]*>\n([\s\S]*?)\n<\/reference_translation>/.exec(user)![1]!;
      const hypothesis = /<machine_translation[^>]*>\n([\s\S]*?)\n<\/machine_translation>/.exec(user)![1]!;
      const adequacy = Math.round(chrfpp(hypothesis, reference));
      const errors = adequacy < 80 ? [{ category: "omission", severity: "major", source: "", output: "", note: "Words are missing." }] : [];
      return JSON.stringify({ adequacy, fluency: 90, errors, summary: `overlap ${adequacy}` });
    },
  };
  return provider;
}

function casesOf(corpus: LoadedCorpus): Map<string, CorpusCase> {
  return new Map(corpus.manifest.cases.map((c) => [`${corpus.manifest.name}/${c.id}`, c]));
}

describe("run", () => {
  it("translates every case, target and trial with every engine, once", async () => {
    const { known, runDir, options } = setup(3);
    const result = await run(options([new FakeEngine(known, 0.9), new FakeEngine(known, 0.6)]));
    expect(result).toMatchObject({ planned: 24, alreadyDone: 0, ok: 24, failed: 0 });
    const records = readRecords(runDir);
    expect(new Set(records.map((r) => r.key)).size).toBe(24);
    expect(records.every((r) => r.status === "ok" && r.outputText !== "" && r.timing)).toBe(true);
    const manifest = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(manifest.invocations[0].variants.map((v: { variant: string }) => v.variant)).toEqual(["fake-90", "fake-60"]);
    expect(manifest.invocations[0].corpora[0]).toMatchObject({ name: "test-corpus", cases: 3 });
  });

  it("resumes: a second run redoes nothing, and adding an engine runs only that engine", async () => {
    const { known, runDir, options } = setup(3);
    await run(options([new FakeEngine(known, 0.9)]));
    const again = await run(options([new FakeEngine(known, 0.9)]));
    expect(again).toMatchObject({ alreadyDone: 12, ok: 0 });
    const added = await run(options([new FakeEngine(known, 0.9), new FakeEngine(known, 0.6)]));
    expect(added).toMatchObject({ planned: 24, alreadyDone: 12, ok: 12 });
    expect(JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")).invocations.length).toBe(3);
  });

  it("retries a failed session, records one that never works, and redoes it on resume", async () => {
    const { known, runDir, options } = setup(1);
    const flaky = await run(options([new FakeEngine(known, 0.9, 1)], { attempts: 2, targets: ["en"], trials: 1, concurrency: 1 }));
    expect(flaky).toMatchObject({ ok: 1, failed: 0 });
    expect(readRecords(runDir)[0]!.attempts).toBe(2);

    const second = setup(1);
    const dead = await run(second.options([new FakeEngine(second.known, 0.9, 5)], { targets: ["en"], trials: 1, concurrency: 1 }));
    expect(dead).toMatchObject({ ok: 0, failed: 1 });
    expect(readRecords(second.runDir)[0]).toMatchObject({ status: "failed", error: "fake engine: simulated session failure" });
    const retried = await run(second.options([new FakeEngine(second.known, 0.9)], { targets: ["en"], trials: 1 }));
    expect(retried).toMatchObject({ alreadyDone: 0, ok: 1 });
    expect(readRecords(second.runDir)).toHaveLength(1);
    expect(readRecords(second.runDir)[0]!.status).toBe("ok");
  });

  it("survives a record cut short by a crash", async () => {
    const { known, runDir, options } = setup(2);
    await run(options([new FakeEngine(known, 0.9)], { trials: 1 }));
    appendFileSync(join(runDir, "records.jsonl"), '{"key":"fake-90|test-corpus/case-1|en|1","status":"o');
    expect(readRecords(runDir)).toHaveLength(4);
  });

  it("stops before spending when the estimate is over budget", async () => {
    const { known, runDir, options } = setup(2);
    const costly = new FakeEngine(known, 0.9);
    costly.estimateUsd = () => 1;
    await expect(run(options([costly], { budgetUsd: 3 }))).rejects.toThrow(/estimated \$8\.00 is over the \$3\.00 budget/);
    expect(existsSync(join(runDir, "records.jsonl"))).toBe(false);
  });

  it("skips a target that is the language being spoken, and refuses a run with nothing in it", async () => {
    const { known, options } = setup(2);
    const result = await run(options([new FakeEngine(known, 0.9)], { targets: ["et", "en"], trials: 1 }));
    expect(result.planned).toBe(2);
    await expect(run(options([new FakeEngine(known, 0.9)], { targets: ["et"] }))).rejects.toThrow(/nothing to run/);
    await expect(run(options([new FakeEngine(known, 0.9), new FakeEngine(known, 0.9)]))).rejects.toThrow(/share a variant name/);
  });
});

describe("score and report", () => {
  it("ranks the better engine first, and says the gap is real", async () => {
    const { corpus, known, runDir, options } = setup(12);
    await run(options([new FakeEngine(known, 0.9), new FakeEngine(known, 0.55)]));
    const summary = await score({ runDir, corpora: [corpus], languageName: names });
    const group = (variant: string, pair: string) => summary.groups.find((g) => g.variant === variant && g.pair === pair)!;
    expect(group("fake-90", "et→en").metrics.chrf!.mean).toBeGreaterThan(group("fake-55", "et→en").metrics.chrf!.mean + 15);
    expect(group("fake-90", "et→en").cases).toBe(12);
    expect(group("fake-90", "all").cases).toBe(24);
    expect(group("fake-90", "et→en").metrics.sourceErrorRate!.mean).toBe(0);
    expect(group("fake-90", "et→en").trialSpread.chrf).toBeGreaterThan(0);
    expect(group("fake-90", "et→en").metrics.adequacy).toBeNull();
    const verdict = summary.comparisons.find((c) => c.pair === "all" && c.metric === "chrf")!;
    expect([verdict.a, verdict.b]).toEqual(["fake-55", "fake-90"]);
    expect(verdict.comparison.delta).toBeLessThan(-15);
    expect(verdict.comparison.significant).toBe(true);
    expect(verdict.comparison.n).toBe(24);

    const report = renderReport({ summary, scores: readScores(runDir), records: readRecords(runDir), cases: casesOf(corpus), runDir });
    expect(report).toContain("No judge was used");
    expect(report).toContain("**fake-90 better**");
    expect(report).toContain("The smallest language pair has 12 recording(s)");
    expect(report).toContain("## Worst translations, by chrF++");
  });

  it("does not call two runs of the same engine different", async () => {
    const { corpus, known, runDir, options } = setup(12);
    const twin = new FakeEngine(known, 0.8);
    Object.defineProperty(twin, "variant", { value: "fake-80-twin" });
    await run(options([new FakeEngine(known, 0.8), twin]));
    const summary = await score({ runDir, corpora: [corpus], languageName: names });
    expect(summary.comparisons.find((c) => c.pair === "all" && c.metric === "chrf")!.comparison.significant).toBe(false);
  });

  it("judges every translation once, checks the judge, and caches its verdicts", async () => {
    const { corpus, known, runDir, options } = setup(12);
    await run(options([new FakeEngine(known, 0.95), new FakeEngine(known, 0.5)]));
    const judge = overlapJudge();
    const summary = await score({ runDir, corpora: [corpus], judge, controls: 6, languageName: names });
    expect(summary.judge).toBe("test:overlap");
    expect(summary.judgeFailures).toBe(0);
    expect(summary.calibration).toMatchObject({ trusted: true, passReference: 1, passUnrelated: 1, passTruncated: 1, controls: 18 });
    const adequacy = (variant: string) => summary.groups.find((g) => g.variant === variant && g.pair === "all")!.metrics.adequacy!.mean;
    expect(adequacy("fake-95")).toBeGreaterThan(adequacy("fake-50") + 20);
    expect(summary.errors["fake-50"]!.omission!.major).toBeGreaterThan(0);
    expect(readScores(runDir).every((s) => s.judge && s.mqm !== null)).toBe(true);

    const calls = judge.calls;
    expect(calls).toBeLessThanOrEqual(96 + 18);
    await score({ runDir, corpora: [corpus], judge, controls: 6, languageName: names });
    expect(judge.calls).toBe(calls);

    const report = renderReport({ summary, scores: readScores(runDir), records: readRecords(runDir), cases: casesOf(corpus), runDir });
    expect(report).toContain("The judge passed all three checks.");
    expect(report).toContain("## Errors the judge found");
    expect(report).toContain("## Worst translations, by meaning");
  });

  it("flags a judge that fails its checks, and counts verdicts it could not give", async () => {
    const { corpus, known, runDir, options } = setup(8);
    await run(options([new FakeEngine(known, 0.9)], { trials: 1 }));
    const generous: JudgeProvider = { id: "test:generous", complete: async () => JSON.stringify({ adequacy: 96, fluency: 96, errors: [], summary: "fine" }) };
    const summary = await score({ runDir, corpora: [corpus], judge: generous, controls: 4, languageName: names });
    expect(summary.calibration!.trusted).toBe(false);
    const report = renderReport({ summary, scores: readScores(runDir), records: readRecords(runDir), cases: casesOf(corpus), runDir });
    expect(report).toContain("The judge FAILED its checks");

    const broken: JudgeProvider = { id: "test:broken", complete: async () => "not json" };
    const none = await score({ runDir, corpora: [corpus], judge: broken, controls: 0, languageName: names });
    expect(none.judgeFailures).toBe(16);
    expect(none.groups[0]!.metrics.adequacy).toBeNull();
  });

  it("keeps failed and silent sessions out of quality and in the counts", async () => {
    const { corpus, known, runDir, options } = setup(4);
    const silent = new FakeEngine(known, 0.9);
    Object.defineProperty(silent, "variant", { value: "silent" });
    const translate = silent.translate.bind(silent);
    silent.translate = async (request) => ({ ...(await translate(request)), outputText: "" });
    await run(options([silent, new FakeEngine(known, 0.9, 3)], { trials: 1, concurrency: 1, seed: 3 }));
    const summary = await score({ runDir, corpora: [corpus], languageName: names });
    const all = (variant: string) => summary.groups.find((g) => g.variant === variant && g.pair === "all")!;
    expect(all("silent")).toMatchObject({ records: 8, failed: 0, empty: 8 });
    expect(all("silent").metrics.chrf!.mean).toBe(0);
    expect(all("fake-90")).toMatchObject({ records: 8, failed: 3, empty: 0, cases: 8 });
    expect(all("fake-90").metrics.chrf!.n).toBe(5);
    const report = renderReport({ summary, scores: readScores(runDir), records: readRecords(runDir), cases: casesOf(corpus), runDir });
    expect(report).toContain("## Sessions that could not run");
  });

  it("refuses to score records against the wrong corpus, or an empty run", async () => {
    const { known, runDir, options } = setup(2);
    await run(options([new FakeEngine(known, 0.9)], { trials: 1 }));
    const other = loadCorpus(writeCorpus(1, "other"), isTarget);
    await expect(score({ runDir, corpora: [other], languageName: names })).rejects.toThrow(/not in the corpora given/);
    await expect(score({ runDir: mkdtempSync(join(tmpdir(), "bench-empty-")), corpora: [other], languageName: names })).rejects.toThrow(/no records yet/);
  });
});
