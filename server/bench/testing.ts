/// Helpers shared by the tests: a small corpus written to a temp directory.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeWav, floatToPcm16 } from "./audio";
import type { CorpusCase, CorpusManifest } from "./types";

/// A second of tone whose pitch depends on `n`, so every case sounds different.
export function toneWav(n: number, seconds = 1): Buffer {
  const samples = new Float32Array(16000 * seconds);
  for (let i = 0; i < samples.length; i++) samples[i] = 0.3 * Math.sin((2 * Math.PI * (200 + 37 * n) * i) / 16000);
  return encodeWav(floatToPcm16(samples), 16000);
}

const SENTENCES = [
  ["the shepherd leads his flock beside the quiet waters every single morning", "пастырь ведет свое стадо к тихим водам каждое утро без исключения"],
  ["blessed are those who make peace for they shall be called children", "блаженны миротворцы ибо они будут названы детьми божьими навсегда"],
  ["the farmer went out early to sow good seed across his field", "земледелец вышел рано чтобы посеять доброе семя на своем поле"],
  ["a city built upon a high hill cannot ever be hidden away", "город построенный на высоком холме никогда не может быть скрыт"],
  ["ask and it will be given seek and you will surely find", "просите и дано будет вам ищите и вы обязательно найдете"],
  ["the wise builder set his house firmly upon the solid rock", "мудрый строитель поставил свой дом прочно на твердом камне"],
] as const;

export function testCases(count: number): CorpusCase[] {
  return Array.from({ length: count }, (_, i) => {
    const [en, ru] = SENTENCES[i % SENTENCES.length]!;
    const suffix = i >= SENTENCES.length ? ` again ${i}` : "";
    return {
      id: `case-${i + 1}`,
      audio: `audio/${i + 1}.wav`,
      sourceLang: "et",
      transcript: `eesti lause number ${i + 1} mille sisu on teada`,
      references: { en: en + suffix, ru: ru + suffix },
    };
  });
}

export function writeCorpus(count = 6, name = "test-corpus", edit?: (manifest: CorpusManifest) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "bench-corpus-"));
  mkdirSync(join(dir, "audio"));
  const manifest: CorpusManifest = { name, description: "written by a test", cases: testCases(count) };
  manifest.cases.forEach((_, i) => writeFileSync(join(dir, "audio", `${i + 1}.wav`), toneWav(i)));
  edit?.(manifest);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  return dir;
}
