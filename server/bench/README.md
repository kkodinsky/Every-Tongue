# Translation benchmark

Measures how well each live translate model translates speech, on recordings
whose correct translation is known, and says whether a difference between two
models is real or noise.

It is a developer tool. Nothing here is deployed, nothing touches a console, a
room or production, and it talks only to the model vendors.

## Quick start

From `server/`, with `GEMINI_API_KEY` in the environment or in
`server/.env.local`:

```
# 1. Get a public corpus: 50 Estonian recordings with English and Russian references.
npm run bench -- corpus fleurs --source et --to en,ru --count 50

# 2. Translate it with every model the console allows, twice each, and score it.
npm run bench -- run --corpus bench/corpus/fleurs-et --to en,ru --judge anthropic:claude-opus-5-5

# 3. Read bench/results/<time>/report.md, and listen to a few files in audio/.
```

Step 2 prints what it will cost and how long it will take before it starts, and
stops if the estimate is over `--budget` (default $10). It runs in real time:
50 ten-second recordings, two languages, two models, two trials is 400
sessions, about $2.66, and about 38 minutes at three sessions at a time (each
session is the recording plus the few seconds the model takes to finish). The
estimate covers the translating only. The judge is billed separately by its
own vendor, and a session that fails and is retried is paid for twice.

With `--judge`, one small request is sent to the judge before any translating
starts, so a missing key or a wrong model id stops the run before it costs
anything.

Try the whole pipeline with no key and no cost:

```
npm run bench -- run --engine fake --corpus bench/corpus/fleurs-et --to en,ru
```

`npm run bench -- help` lists every command and option.

## What it measures

For every recording, target language, model and trial:

| Measure | What it is | Where it comes from |
|---|---|---|
| Meaning, 0-100 | How much of what was said reaches the listener | The judge |
| MQM, 0-100 | 100 minus weighted errors per 100 source words (minor 1, major 5, critical 25) | Arithmetic over the judge's error list |
| Fluency, 0-100 | How natural the translation is in the target language | The judge |
| chrF++ | Character and word overlap with the reference translation | Computed |
| Required terms | Share of the names and terms listed for the case that appear | Computed |
| Hearing error rate | Word error rate of the model's transcript of the speaker (character error rate for Chinese and Japanese) | Computed |
| First audio | Seconds from the first input to the first translated audio | Session clock |
| Average lag | How far behind the speaker the translation runs | Session clock |
| Finish lag | Seconds after the recording ended that the listener finished hearing it, with audio played back in order as a phone would | Session clock |
| Speech per second | Translated speech per second of source; above 1 on a long recording means it cannot keep up | Session clock |
| Failed / Silent | Sessions that could not run, and sessions that ran and said nothing | Counts |

Every mean comes with a 95% bootstrap interval over recordings. Every pair of
variants is compared on the recordings both translated. The size of the gap is
shown with a bootstrap interval; whether it is real is decided by a paired
sign-flip test, corrected (Holm) for every comparison in the same table: each
pair of variants on each of meaning, MQM and chrF++. The report prints the
p-value and says "no significant difference" at 0.05 or above. A small corpus
cannot produce a verdict at all, however one-sided it looks: one comparison
needs at least 6 recordings, the three of a judged two-model run need 7 (when
all three have the same recordings), and the report says so when a table is
under its minimum.

In the row for all languages together, the unit is still the recording: its
scores in each language are averaged first, so 50 recordings in two languages
count as 50, not 100. Two variants are compared there only on the recordings
and languages both got through, so failing on the harder language does not
win a comparison. (A variant's own row in that table still averages whatever
it got through; the report says so when sessions failed.)

## Why it is built this way

**It runs the console's own session.** The setup message and the message
parser are imported from `web/src/lib/geminiLive.ts`. "Every model" means the
allowlist in `web/src/lib/geminiModels.ts`: add a model there and the next run
includes it.

**It plays recordings at the speed they were spoken**, in the console's own
quarter-second pieces, and keeps sending silence afterwards as an open
microphone would. A live model paces itself on the audio clock; feeding it a
file at full speed measures something no congregation will hear.

Two things the console does are left out, on purpose: the noise gate (a
recording is sent as it is) and the instruction it adds when an interpreter is
in the room. A model that is better only with one of those on will not show it
here.

**Each recording is translated more than once** (`--trials`, default 2). A live
model does not say the same thing twice. The report prints the run-to-run
spread, and the statistics treat the recording, not the trial, as the unit.

**The order is shuffled** across variants, so a bad ten minutes at the vendor
is spread over all of them instead of landing on one.

**Failures are not quality.** A session that could not run (refused key, dead
network) is retried, then counted as failed and kept out of the quality
numbers. A session that ran and said nothing is a result: it scores zero on
every quality measure, MQM included. A session the server hung up on part-way
is also a result, and is scored as it came out; the report counts those per
variant, and `--redo-interrupted` replaces them if you judge the hang-ups to be
the vendor's bad hour and not the model. (A warning from the server that it is
about to close counts as an interruption too.)

**Running and scoring are separate.** `run` writes one line per translation to
`records.jsonl` as it finishes, and can be resumed or extended by running it
again with the same `--out`. `score` reads those records and costs nothing but
the judge, whose verdicts are cached by content in `judgements.jsonl`.

Each record carries a fingerprint of the recording it was made from. Replace a
recording and the next `run` redoes its translations. Any that run does not
cover (another language, a model no longer listed) are left out of scoring,
and the report says how many.

**The judge is blind and is itself tested.** It never sees which model produced
a translation. On every scoring run it is also given controls built from the
references: a human reference (should score high), the reference of a
different passage (should score low), and a reference cut in half (should
score clearly lower than the whole). The controls are shown without the
reference, so the judge has to read the source to pass them. The report states
how it did, and tells you not to use the judge columns if it failed. Passing
shows the judge catches gross errors; it does not show it ranks two good
translations correctly, which is why chrF++ is printed beside it.

**chrF++, not BLEU.** Estonian has fourteen cases. A translation with the right
word in a neighbouring case shares most of its characters with the reference
and none of its word tokens.

## Choosing a judge

`--judge provider:model`. Without it, the only quality number is chrF++, and
the report says so.

- `anthropic:claude-opus-5-5` (needs `ANTHROPIC_API_KEY`, or `ant auth login`).
  Recommended for any number a decision rests on: every model under test is
  Google's, and a Google judge may share their blind spots.
- `gemini:<model>` uses `GEMINI_API_KEY`. Give it a current Gemini text model
  id; the benchmark does not guess one.

No fallback model is configured for the judge. If it declines a passage, that
verdict is counted as missing rather than quietly given by a different model.

To check that two judges agree, score the same run with each
(`npm run bench -- score RUNDIR --judge …`) and compare the reports. Verdicts
are cached per judge, so going back costs nothing.

## A corpus of your own

FLEURS is a floor, not the test that matters. It is encyclopedia sentences read
carefully into a good microphone, and the models may have trained on it. The
recordings that decide which model to run on a Sunday are sermons: scripture
references, names, a preacher who changes language mid-sentence, a room.

A corpus is a directory:

```
bench/corpus/tallinn-2026-12/
  manifest.json
  audio/01-john-3.wav
  audio/02-announcements.wav
```

```json
{
  "name": "tallinn-2026-12",
  "description": "Twelve clips from December services, desk feed.",
  "cases": [
    {
      "id": "john-3",
      "audio": "audio/01-john-3.wav",
      "sourceLang": "et",
      "transcript": "Sest nõnda on Jumal maailma armastanud, et ta oma ainusündinud Poja on andnud…",
      "references": {
        "en": "For God so loved the world that he gave his only begotten Son…",
        "ru": "Ибо так возлюбил Бог мир, что отдал Сына Своего Единородного…"
      },
      "terms": { "en": ["John 3|John three", "begotten"], "ru": ["Иоанн", "Единородн"] },
      "tags": ["scripture"]
    }
  ]
}
```

- **audio**: WAV, any rate, mono or stereo. From anything else:
  `ffmpeg -i clip.mp3 -ac 1 -ar 16000 -c:a pcm_s16le clip.wav`
- **transcript**: what is said, checked by someone who speaks the language. It
  is the ground truth for the hearing score and for the judge. A machine
  transcript nobody read makes the benchmark measure agreement with that
  machine.
- **references**: a translation per target language, by a person. Optional per
  target: without one the case is still run and judged against the transcript,
  and gets no chrF++.
- **terms**: words that must appear in the translation, per target. `a|b`
  accepts either. Matched by substring after lowercasing, so write the stem
  (`Единородн`) to accept any ending.
- **tags**: free labels.

`npm run bench -- corpus check DIR` validates all of it and lists every
problem at once. Recordings and results are git-ignored (`*.wav`,
`bench/results/`); a manifest of your own is not, so decide whether a
congregation's words belong in a public repository before committing one.

How much is enough: under about 30 recordings per language pair the intervals
are wide and only large differences show. Clips of 20 to 60 seconds test more
than single sentences do, because lag and dropped clauses appear with length.

## Comparing a glossary, or anything else

A different glossary is a different variant. Run twice into the same
directory and the report compares them:

```
npm run bench -- run --corpus DIR --to en --out bench/results/glossary --models gemini-4-live-translate
npm run bench -- run --corpus DIR --to en --out bench/results/glossary --models gemini-4-live-translate --glossary church.txt
```

## Adding an engine

Implement `Engine` (`engines/engine.ts`): take 16 kHz samples and a target
language, return the two transcripts, the audio, and when each piece arrived.
`engines/geminiLive.ts` is the model to copy and `engines/fake.ts` is the
smallest one. Then construct it in `cli.ts`. Nothing in scoring or reporting
knows which vendor a record came from.

## What it cannot tell you

- **Whether the audio says what the transcript says.** Text scores read the
  model's own transcript of its speech. The translated audio is saved as WAV
  next to the records so a person can listen; nothing checks it automatically.
- **Voice.** Whether the voice is pleasant, steady, or changes gender
  mid-sentence is not measured.
- **The room.** No interpreter bleed, no desk routing, no phones, no network
  between the console and a listener. A recording of a real service captures
  the first two; nothing here captures the rest.
- **Exact lag.** Average lag assumes the translation covers the recording
  evenly, since nothing aligns words to audio. It is fair between models on the
  same recordings and should not be quoted as an absolute.
- **Cost.** The pre-run estimate uses prices read on 2026-12-03 and assumes
  translated speech for the whole recording. It leaves out the judge and any
  retried session. The bill is the truth.
- **MQM on short clips.** One major error in a ten-word sentence costs 50
  points. Read MQM across a corpus, not per recording.

## Files

| File | What it does |
|---|---|
| `cli.ts` | Commands and options |
| `corpus.ts`, `fleurs.ts` | Load and check a corpus; build one from FLEURS |
| `engines/` | The engine interface, Gemini Live, and a stand-in for tests |
| `run.ts` | Stage one: translate, record, resume |
| `metrics/`, `judge/` | Text and timing scores; the judge, its providers and its controls |
| `score.ts`, `stats.ts` | Stage two: score, aggregate, compare |
| `report.ts` | Stage three: `report.md` |

A run directory holds `run.json` (what was run, on which commit, against which
corpus hash), `records.jsonl`, `audio/`, `judgements.jsonl`, `scores.jsonl`,
`summary.json` and `report.md`.
