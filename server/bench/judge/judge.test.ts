import { describe, expect, it } from "vitest";
import type { Judgement } from "../types";
import { buildControls, calibrate, type ControlSource } from "./controls";
import { buildUserMessage, extractJson, judge, judgeKey, mqmScore, parseJudgement, type JudgeProvider, type JudgeTask } from "./judge";
import { geminiJudge, judgeFromSpec } from "./providers";

const task: JudgeTask = {
  sourceLang: "et",
  target: "en",
  sourceName: "Estonian",
  targetName: "English",
  transcript: "Sest nõnda on Jumal maailma armastanud",
  reference: "For God so loved the world",
  hypothesis: "For God loved the world so much",
};
const verdict = (adequacy: number, errors: Judgement["errors"] = []): Judgement => ({ adequacy, fluency: 90, errors, summary: "ok" });
const provider = (replies: (string | Error)[]): JudgeProvider & { calls: string[] } => {
  const calls: string[] = [];
  return {
    id: "test:judge",
    calls,
    async complete(_system, user) {
      calls.push(user);
      const reply = replies[Math.min(calls.length - 1, replies.length - 1)]!;
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
};

describe("judge", () => {
  it("shows the judge the transcript, the reference and the translation, and nothing about which model", () => {
    const message = buildUserMessage(task);
    expect(message).toContain(task.transcript);
    expect(message).toContain(task.reference!);
    expect(message).toContain(task.hypothesis);
    expect(message).not.toMatch(/gemini|model/i);
    expect(buildUserMessage({ ...task, reference: null })).toContain("No reference translation");
  });

  it("reads a verdict out of a fenced or chatty reply", () => {
    const json = JSON.stringify(verdict(88));
    expect(extractJson("```json\n" + json + "\n```")).toEqual(verdict(88));
    expect(parseJudgement(`Here is my review: ${json}`).adequacy).toBe(88);
  });

  it("rejects a verdict outside the scale or with an unknown severity", () => {
    expect(() => parseJudgement(JSON.stringify(verdict(140)))).toThrow();
    expect(() => parseJudgement(JSON.stringify({ ...verdict(50), errors: [{ category: "omission", severity: "huge", source: "", output: "", note: "" }] }))).toThrow();
    expect(() => parseJudgement("I cannot judge this.")).toThrow(/no JSON/);
  });

  it("asks once more after an unreadable reply, then gives up rather than invent a score", async () => {
    const recovers = provider(["not json", JSON.stringify(verdict(70))]);
    expect((await judge(recovers, task, 0)).adequacy).toBe(70);
    expect(recovers.calls.length).toBe(2);
    const broken = provider([new Error("rate limited")]);
    await expect(judge(broken, task, 0)).rejects.toThrow(/judge failed: rate limited/);
    expect(broken.calls.length).toBe(2);
  });

  it("scores silence as zero without spending a request", async () => {
    const unused = provider([JSON.stringify(verdict(99))]);
    const result = await judge(unused, { ...task, hypothesis: "  " });
    expect(result.adequacy).toBe(0);
    expect(result.errors[0]!.severity).toBe("critical");
    expect(unused.calls.length).toBe(0);
  });

  it("derives MQM from the error list per hundred source words", () => {
    const error = (severity: "minor" | "major" | "critical") => ({ category: "mistranslation" as const, severity, source: "", output: "", note: "" });
    const twentyWords = Array.from({ length: 20 }, () => "sõna").join(" ");
    expect(mqmScore(verdict(90), twentyWords, "some words")).toBe(100);
    expect(mqmScore(verdict(90, [error("minor"), error("major")]), twentyWords, "some words")).toBe(70);
    expect(mqmScore(verdict(90, [error("critical")]), twentyWords, "some words")).toBe(0);
  });

  it("scores a session that said nothing as the worst MQM, not as error-free", async () => {
    const silent = await judge(provider([]), { ...task, hypothesis: "" });
    // One critical error over a long sermon would barely dent the score; silence is zero whatever the length.
    const sermon = Array.from({ length: 2000 }, () => "sõna").join(" ");
    expect(mqmScore(silent, sermon, "")).toBe(0);
    expect(mqmScore(verdict(90), sermon, "  ")).toBe(0);
  });

  it("keys a verdict by its content and its judge", () => {
    expect(judgeKey("a:b", task)).toBe(judgeKey("a:b", { ...task }));
    expect(judgeKey("a:b", task)).not.toBe(judgeKey("a:c", task));
    expect(judgeKey("a:b", task)).not.toBe(judgeKey("a:b", { ...task, hypothesis: "different" }));
  });
});

describe("judge controls", () => {
  const sources: ControlSource[] = Array.from({ length: 6 }, (_, i) => ({
    caseKey: `c/${i}|en`,
    task: { ...task, reference: `reference number ${i} has at least eight words in it for sure`, hypothesis: "whatever the model said" },
  }));

  it("builds a reference, a truncated and an unrelated control per case", () => {
    const controls = buildControls(sources, 4);
    expect(controls.length).toBe(12);
    for (const control of controls) {
      // The judge is not shown the reference: with it, the controls would be a string comparison.
      expect(control.task.reference).toBeNull();
      const reference = sources.find((s) => s.caseKey === control.caseKey)!.task.reference!;
      if (control.kind === "reference") expect(control.task.hypothesis).toBe(reference);
      if (control.kind === "truncated") expect(reference.startsWith(control.task.hypothesis) && control.task.hypothesis.length < reference.length).toBe(true);
      if (control.kind === "unrelated") {
        expect(control.task.hypothesis).not.toBe(reference);
        expect(sources.some((s) => s.task.reference === control.task.hypothesis)).toBe(true);
      }
    }
    expect(buildControls(sources, 4)).toEqual(controls);
  });

  it("skips references too short to cut in half fairly", () => {
    expect(buildControls([{ caseKey: "x", task: { ...task, reference: "too short" } }], 5)).toEqual([]);
  });

  it("trusts a judge that tells the controls apart", () => {
    const controls = buildControls(sources, 5);
    const sound = controls.map((control) => ({ control, judgement: verdict({ reference: 97, truncated: 55, unrelated: 4 }[control.kind]) }));
    const result = calibrate("test:judge", sound);
    expect(result.trusted).toBe(true);
    expect(result.reference).toBe(97);
    expect(result.passUnrelated).toBe(1);
  });

  it("does not trust a judge that likes everything, or misses a missing half", () => {
    const controls = buildControls(sources, 5);
    const generous = calibrate("j", controls.map((control) => ({ control, judgement: verdict(95) })));
    expect(generous.trusted).toBe(false);
    expect(generous.passUnrelated).toBe(0);
    expect(generous.passTruncated).toBe(0);
    const inattentive = calibrate("j", controls.map((control) => ({ control, judgement: verdict({ reference: 96, truncated: 90, unrelated: 5 }[control.kind]) })));
    expect(inattentive.trusted).toBe(false);
    expect(calibrate("j", []).trusted).toBe(false);
  });
});

describe("judge providers", () => {
  it("calls Gemini with the key in a header, never the URL, and reads the text back", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetcher = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"a":' }, { text: "1}" }] } }] }));
    }) as unknown as typeof fetch;
    const gemini = geminiJudge("models/some-text-model", "k-123", fetcher);
    expect(gemini.id).toBe("gemini:some-text-model");
    expect(await gemini.complete("system", "user")).toBe('{"a":1}');
    expect(seen!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/some-text-model:generateContent");
    expect(seen!.url).not.toContain("k-123");
    expect((seen!.init.headers as Record<string, string>)["x-goog-api-key"]).toBe("k-123");
    const body = JSON.parse(seen!.init.body as string);
    expect(body.systemInstruction.parts[0].text).toBe("system");
    expect(body.contents[0].parts[0].text).toBe("user");
  });

  it("turns an API error into a message that names it", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 })) as unknown as typeof fetch;
    await expect(geminiJudge("nope", "k", fetcher).complete("s", "u")).rejects.toThrow("Gemini 404: model not found");
  });

  it("refuses a judge it cannot build before any money is spent", () => {
    expect(() => judgeFromSpec("claude")).toThrow(/provider:model/);
    expect(() => judgeFromSpec("openai:gpt")).toThrow(/unknown judge provider/);
    expect(() => judgeFromSpec("gemini:some-model", {})).toThrow(/GEMINI_API_KEY/);
    expect(judgeFromSpec("gemini:some-model", { GEMINI_API_KEY: "k" }).id).toBe("gemini:some-model");
  });
});
