import { describe, expect, it } from "vitest";
import {
  savedTranscripts,
  shareTranscripts,
  TranscriptRecorder,
  transcriptText,
  type ShareResult,
  type TranscriptDb,
  type TranscriptLine,
  type TranscriptSession,
} from "./transcripts";

const G4 = "models/gemini-4-live-translate";
const G35 = "models/gemini-3.5-live-translate-preview";

export class MemoryTranscripts implements TranscriptDb {
  held = new Map<string, TranscriptSession>();
  kept: TranscriptLine[] = [];
  fail = false;
  async putSession(s: TranscriptSession) {
    if (this.fail) throw new Error("disk full");
    this.held.set(s.id, s);
  }
  async addLine(line: TranscriptLine) {
    if (this.fail) throw new Error("disk full");
    if (this.held.has(line.sessionId)) this.kept.push(line);
  }
  async sessions() {
    return [...this.held.values()];
  }
  async lines(id: string) {
    return this.kept.filter((l) => l.sessionId === id);
  }
  async remove(id: string) {
    this.held.delete(id);
    this.kept = this.kept.filter((l) => l.sessionId !== id);
  }
}

function rig() {
  const db = new MemoryTranscripts();
  const clock = { ms: 1_000 };
  let n = 0;
  const rec = new TranscriptRecorder(db, () => clock.ms, () => `l${++n}`);
  return { db, clock, rec };
}

describe("TranscriptRecorder", () => {
  it("keeps nothing until a session is begun", async () => {
    const { db, rec } = rig();
    rec.note("en", "said", "Hello.", G4);
    await rec.flush();
    expect(db.kept).toEqual([]);
  });

  it("joins deltas into sentences, per language and per side", async () => {
    const { db, rec } = rig();
    rec.begin("s", "org", ["en"]);
    rec.note("en", "heard", "Tere ", G4);
    rec.note("en", "said", "Good ", G4);
    rec.note("en", "heard", "hommikust.", G4);
    rec.note("en", "said", "morning.", G4);
    rec.note("en", "said", " And", G4);
    await rec.end();
    expect(db.kept.map((l) => [l.role, l.text])).toEqual([
      ["heard", "Tere hommikust."],
      ["said", "Good morning."],
      ["said", "And"],
    ]);
    expect(db.held.get("s")?.endedAtMs).toBe(1_000);
  });

  it("starts a new line after a pause, a new connection, or a different model", async () => {
    const { db, clock, rec } = rig();
    rec.begin("s", null, ["en"]);
    rec.note("en", "said", "one", G4);
    clock.ms += 6_000;
    rec.note("en", "said", "two", G4);
    rec.breakLines("en");
    rec.note("en", "said", "three", G4);
    rec.note("en", "said", "four", G35);
    await rec.end();
    expect(db.kept.map((l) => [l.text, l.model])).toEqual([["one", G4], ["two", G4], ["three", G4], ["four", G35]]);
  });

  it("adds a language a phone asked for mid-session", async () => {
    const { db, rec } = rig();
    rec.begin("s", null, ["en"]);
    rec.note("ko", "said", "안녕하세요.", G4);
    await rec.end();
    expect(db.held.get("s")?.languages).toEqual(["en", "ko"]);
  });

  it("leaves nothing behind for a session in which nobody spoke", async () => {
    const { db, rec } = rig();
    rec.begin("s", null, ["en"]);
    await rec.end();
    expect(db.held.size).toBe(0);
  });

  it("says a failed write once and never throws", async () => {
    const { db, rec } = rig();
    const said: string[] = [];
    rec.onProblem = (m) => said.push(m);
    db.fail = true;
    rec.begin("s", null, ["en"]);
    rec.note("en", "said", "One.", G4);
    rec.note("en", "said", "Two.", G4);
    await rec.end();
    expect(said).toEqual(["transcript not fully saved on this laptop: disk full"]);
  });
});

describe("savedTranscripts", () => {
  const session = (id: string, churchId: string | null, startedAtMs: number): TranscriptSession => ({
    id, churchId, startedAtMs, endedAtMs: null, languages: ["en"],
  });
  it("shows only this organization's, newest first, and deletes anyone's past 90 days", async () => {
    const db = new MemoryTranscripts();
    const day = 86_400_000;
    const now = 200 * day;
    for (const s of [session("a", "x", now - 5 * day), session("b", "x", now), session("c", "y", now), session("old", "y", now - 91 * day)])
      await db.putSession(s);
    expect((await savedTranscripts(db, "x", now)).map((s) => s.id)).toEqual(["b", "a"]);
    expect([...db.held.keys()]).toEqual(["a", "b", "c"]);
  });
});

it("writes a file with each language's heard and translated lines in order, and the models used", async () => {
  const { db, clock, rec } = rig();
  rec.begin("s", null, ["en", "ko"]);
  rec.note("en", "heard", "Tere.", G4);
  clock.ms += 1_000;
  rec.note("en", "said", "Hello.", G4);
  await rec.end();
  const text = transcriptText(db.held.get("s")!, [...db.kept].reverse());
  expect(text).toContain("Model: Gemini 4 Live Translate\n");
  expect(text.indexOf("Tere.")).toBeLessThan(text.indexOf("Hello."));
  expect(text).toContain("ENGLISH");
  expect(text).not.toContain("KOREAN");
});

describe("shareTranscripts", () => {
  const NOW = 1_000_000_000;
  const setup = async (over: Partial<TranscriptSession> = {}, lines = 1) => {
    const db = new MemoryTranscripts();
    await db.putSession({
      id: "s", churchId: "x", startedAtMs: NOW - 1000, endedAtMs: NOW, languages: ["en"], consentId: "yes", ...over,
    });
    for (let i = 0; i < lines; i++)
      await db.addLine({ id: `l${i}`, sessionId: "s", language: "en", role: "said", atMs: NOW, seq: i, model: G4, text: "a" });
    const sent: number[] = [];
    const run = (answer: ShareResult = "stored", busy = () => false) =>
      shareTranscripts(db, { churchId: "x", consentId: "yes", nowMs: NOW, recordingId: null, busy }, async (_s, l) => {
        sent.push(l.length);
        return answer;
      });
    return { db, sent, run };
  };

  it("sends a finished session once, in batches", async () => {
    const { sent, run } = await setup({}, 450);
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    expect(sent).toEqual([200, 200, 50]);
  });

  it("never sends a session recorded without this consent, another organization's, or one still running", async () => {
    for (const over of [{ consentId: null }, { consentId: undefined }, { consentId: "older" }, { churchId: "y" }, { endedAtMs: null }]) {
      const { sent, run } = await setup(over);
      await run();
      expect(sent).toEqual([]);
    }
  });

  it("does not mark a session sent when the server would not take it, or a session went live", async () => {
    const refused = await setup();
    await refused.run("later");
    expect(refused.db.held.get("s")?.sharedAtMs).toBeUndefined();
    const live = await setup();
    await live.run("stored", () => true);
    expect(live.sent).toEqual([]);
  });

  it("withdrawing mid-session leaves it saved and unshared", async () => {
    const { db, rec } = rig();
    rec.begin("s", "x", ["en"], "yes");
    rec.note("en", "said", "Before.", G4);
    expect(rec.sharing).toBe(true);
    rec.withdraw();
    rec.note("en", "said", "After.", G4);
    await rec.end();
    expect(db.held.get("s")?.consentId).toBeNull();
    expect(db.kept).toHaveLength(2);
  });
});
