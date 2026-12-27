import { describe, expect, it, vi } from "vitest";
import { MemoryTranscripts } from "../ui/testing/memoryTranscripts";
import {
  savedTranscripts,
  shareTranscripts,
  TranscriptRecorder,
  transcriptText,
  type ShareResult,
  type TranscriptSession,
} from "./transcripts";

const G4 = "models/gemini-4-live-translate";
const G35 = "models/gemini-3.5-live-translate-preview";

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
    expect(db.kept.size).toBe(0);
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
    expect([...db.kept.values()].map((l) => [l.role, l.text])).toEqual([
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
    expect([...db.kept.values()].map((l) => [l.text, l.model])).toEqual([["one", G4], ["two", G4], ["three", G4], ["four", G35]]);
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

  it("says a failed write once, and loses nothing when the disk comes back", async () => {
    const { db, rec } = rig();
    const said: string[] = [];
    rec.onProblem = (m) => said.push(m);
    db.fail = true;
    rec.begin("s", null, ["en"]);
    rec.note("en", "said", "One.", G4);
    await rec.settled();
    rec.note("en", "said", "Two.", G4);
    await rec.settled();
    expect(said).toEqual(["transcript not fully saved on this laptop: disk full"]);
    expect(rec.failing).toBe(true);
    db.fail = false;
    rec.note("en", "said", "Three.", G4);
    await rec.settled();
    expect(rec.failing).toBe(false);
    expect([...db.kept.values()].map((l) => l.text)).toEqual(["One.", "Two.", "Three."]);
  });

  it("stops, and does not bring the session back, when it is deleted in another window", async () => {
    const { db, rec } = rig();
    const said: string[] = [];
    rec.onProblem = (m) => said.push(m);
    rec.begin("s", null, ["en"]);
    rec.note("en", "said", "One.", G4);
    await rec.settled();
    await db.remove("s");
    rec.note("ko", "said", "Two.", G4);
    await rec.settled();
    expect(rec.recordingId).toBeNull();
    expect(said).toHaveLength(1);
    await rec.end();
    expect(db.held.size + db.kept.size).toBe(0);
  });

  it("writes every open line in one go, at once, when the page goes away", async () => {
    const { db, rec } = rig();
    rec.begin("s", null, ["en"]);
    rec.note("en", "said", "Done.", G4);
    await rec.settled();
    const ordinary = vi.spyOn(db, "write");
    rec.note("en", "heard", "open", G4);
    rec.note("ko", "said", "open", G4);
    rec.release();
    expect(db.kept.size).toBe(3); // with nothing awaited
    expect(ordinary).not.toHaveBeenCalled();
    // A page that turned out to stay carries on.
    rec.note("en", "said", "More.", G4);
    await rec.end();
    expect(db.kept.size).toBe(4);
    expect(db.held.get("s")?.languages).toEqual(["en", "ko"]);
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
      await db.write(s, []);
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
  const text = transcriptText(db.held.get("s")!, [...db.kept.values()].reverse());
  expect(text).toContain("Model: Gemini 4 Live Translate\n");
  expect(text.indexOf("Tere.")).toBeLessThan(text.indexOf("Hello."));
  expect(text).toContain("ENGLISH");
  expect(text).not.toContain("KOREAN");
});

describe("shareTranscripts", () => {
  const NOW = 1_000_000_000;
  const setup = async (over: Partial<TranscriptSession> = {}, lines = 1) => {
    const db = new MemoryTranscripts();
    await db.write({
      id: "s", churchId: "x", startedAtMs: NOW - 1000, endedAtMs: NOW, languages: ["en"], consentId: "yes", ...over,
    }, []);
    for (let i = 0; i < lines; i++)
      db.kept.set(`l${i}`, { id: `l${i}`, sessionId: "s", language: "en", role: "said", atMs: NOW, seq: i, model: G4, text: "a" });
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
    expect((await run()).sent).toBe(1);
    expect((await run()).sent).toBe(0);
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

  it("goes on to older sessions past one the server will never take", async () => {
    const { db } = await setup();
    await db.write({ id: "older", churchId: "x", startedAtMs: NOW - 5000, endedAtMs: NOW, languages: ["en"], consentId: "yes" }, [
      { id: "o", sessionId: "older", language: "en", role: "said", atMs: NOW, seq: 0, model: G4, text: "a" },
    ]);
    const { sent } = await shareTranscripts(
      db, { churchId: "x", consentId: "yes", nowMs: NOW, recordingId: null, busy: () => false },
      async (session) => (session.id === "s" ? "refused" : "stored"),
    );
    expect(sent).toBe(1);
    expect(db.held.get("older")?.sharedAtMs).toBe(NOW);
    expect(db.held.get("s")).toMatchObject({ shareRefused: true });
    expect(db.held.get("s")?.sharedAtMs).toBeUndefined();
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
    expect(db.kept.size).toBe(2);
  });
});
