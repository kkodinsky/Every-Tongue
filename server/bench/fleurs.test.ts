import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { loadCorpus } from "./corpus";
import { buildFleursCorpus, FLEURS_CONFIG, parseTsv, planCases, tarEntries } from "./fleurs";
import { GEMINI_TARGETS } from "../web/src/lib/geminiLive";
import { toneWav } from "./testing";

function tar(files: { name: string; data: Buffer }[]): Buffer {
  const blocks: Buffer[] = [];
  const entry = (name: string, data: Buffer, type: string) => {
    const header = Buffer.alloc(512);
    header.write(name, 0, "utf8");
    header.write(data.length.toString(8).padStart(11, "0"), 124, "ascii");
    header.write(type, 156, "ascii");
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  };
  entry("dev/", Buffer.alloc(0), "5");
  for (const file of files) entry(file.name, file.data, "0");
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

async function* inPieces(bytes: Buffer, size: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

const row = (id: string, file: string, text: string) => `${id}\t${file}\t${text}\t${text.toLowerCase()}\tp h o n\t16000\tFEMALE`;

describe("parseTsv", () => {
  it("reads id, file and the sentence as written, and skips broken lines", () => {
    expect(parseTsv([row("12", "a.wav", "Tere, maailm!"), "", "junk", row("13", "b.wav", "Teine.")].join("\n"))).toEqual([
      { id: "12", file: "a.wav", text: "Tere, maailm!" },
      { id: "13", file: "b.wav", text: "Teine." },
    ]);
  });
});

describe("planCases", () => {
  it("keeps sentences present in every language, one recording each", () => {
    const plan = planCases(
      "et",
      parseTsv([row("1", "a.wav", "Üks"), row("1", "a2.wav", "Üks"), row("2", "b.wav", "Kaks"), row("3", "c.wav", "Kolm")].join("\n")),
      {
        en: parseTsv([row("1", "x.wav", "One"), row("2", "y.wav", "Two"), row("3", "z.wav", "Three")].join("\n")),
        ru: parseTsv([row("1", "x.wav", "Один"), row("3", "z.wav", "Три")].join("\n")),
      },
    );
    expect([...plan.keys()]).toEqual(["a.wav", "c.wav"]);
    expect(plan.get("a.wav")).toEqual({
      id: "et-1",
      audio: "audio/a.wav",
      sourceLang: "et",
      transcript: "Üks",
      references: { en: "One", ru: "Один" },
      tags: ["fleurs", "read-speech"],
    });
  });
});

describe("tarEntries", () => {
  const files = [
    { name: "dev/a.wav", data: Buffer.from("A".repeat(700)) },
    { name: "dev/b.wav", data: Buffer.from("B".repeat(512)) },
    { name: "dev/c.wav", data: Buffer.from("C") },
  ];

  it("yields wanted files whole, however the stream is cut up", async () => {
    for (const size of [1, 100, 511, 513, 100000]) {
      const got: Record<string, string> = {};
      for await (const entry of tarEntries(inPieces(tar(files), size), (name) => name !== "dev/b.wav")) got[entry.name] = entry.data.toString();
      expect(got).toEqual({ "dev/a.wav": "A".repeat(700), "dev/c.wav": "C" });
    }
  });

  it("lets the reader stop early", async () => {
    let read = 0;
    async function* counted() {
      for await (const piece of inPieces(tar(files), 512)) {
        read += piece.length;
        yield piece;
      }
    }
    for await (const entry of tarEntries(counted(), () => true)) {
      expect(entry.name).toBe("dev/a.wav");
      break;
    }
    expect(read).toBeLessThan(tar(files).length);
  });
});

describe("buildFleursCorpus", () => {
  it("maps every language the console speaks", () => {
    for (const language of GEMINI_TARGETS) expect(FLEURS_CONFIG[language.code], language.code).toBeTruthy();
  });

  it("writes a corpus the loader accepts, taking only as many recordings as asked", async () => {
    const pages: Record<string, string | Buffer> = {
      "et_ee/dev.tsv": [row("1", "a.wav", "Esimene lause."), row("2", "b.wav", "Teine lause."), row("3", "c.wav", "Kolmas lause.")].join("\n"),
      "en_us/dev.tsv": [row("1", "x.wav", "First sentence."), row("2", "y.wav", "Second sentence."), row("3", "z.wav", "Third sentence.")].join("\n"),
      "et_ee/audio/dev.tar.gz": gzipSync(tar(["a.wav", "b.wav", "c.wav"].map((name, i) => ({ name: `dev/${name}`, data: toneWav(i) })))),
    };
    const fetcher = (async (url: string) => {
      const page = Object.entries(pages).find(([path]) => url.endsWith(path));
      if (!page) return new Response("no", { status: 404 });
      return new Response(typeof page[1] === "string" ? page[1] : new Uint8Array(page[1]));
    }) as unknown as typeof fetch;
    const outDir = mkdtempSync(join(tmpdir(), "bench-fleurs-"));
    const manifest = await buildFleursCorpus({ source: "et", targets: ["en", "et"], count: 2, split: "dev", outDir, fetcher });
    expect(manifest.cases.map((c) => c.id)).toEqual(["et-1", "et-2"]);
    expect(manifest.license).toContain("CC BY 4.0");
    const loaded = loadCorpus(outDir, (code) => ["en", "et"].includes(code));
    expect(loaded.manifest.cases[1]!.references).toEqual({ en: "Second sentence." });
    expect(readFileSync(join(outDir, "audio", "a.wav")).equals(toneWav(0))).toBe(true);
  });

  it("explains a language it has no mapping for, or a missing index", async () => {
    const none = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
    const base = { count: 1, split: "dev" as const, outDir: tmpdir(), fetcher: none };
    await expect(buildFleursCorpus({ ...base, source: "xx", targets: ["en"] })).rejects.toThrow(/no mapping for "xx"/);
    await expect(buildFleursCorpus({ ...base, source: "et", targets: ["en"] })).rejects.toThrow(/index for et: HTTP 404/);
    await expect(buildFleursCorpus({ ...base, source: "et", targets: ["et"] })).rejects.toThrow(/at least one target/);
  });
});
