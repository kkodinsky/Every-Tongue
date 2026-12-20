# Translation benchmark

Measures how well live translation systems translate speech, on recordings
whose correct translation is known, ranks them on a leaderboard, and says
whether a difference between two of them is real or noise.

Three systems can be run: Gemini Live translate (every model the console
allows), OpenAI's `gpt-realtime-translate`, and Azure AI Speech translation.

It is a developer tool. Nothing here is deployed, nothing touches a console, a
room or production, and it talks only to the model vendors.

## Quick start

From `server/`, with a key for each system you want to run in the environment
or in `server/.env.local` (`npm run bench -- systems` lists them and says which
are set):

```
# 1. Get a public corpus: 50 Estonian recordings with English and Russian references.
npm run bench -- corpus fleurs --source et --to en,ru --count 50

# 2. Translate it with every system that has a key, twice each, and score it.
npm run bench -- run --corpus bench/corpus/fleurs-et --to en,ru --systems all

# 3. Read bench/results/<time>/leaderboard.md for the ranking and report.md for
#    the detail, and listen to a few files in audio/.
```

`--systems` takes `gemini` (the default), `openai`, `azure`, any of them
together, or `all`. A judge is optional and never part of the ranking: add
`--judge anthropic:claude-opus-5-5` for a second opinion in its own column.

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
npm run bench -- run --systems fake --corpus bench/corpus/fleurs-et --to en,ru
```

`npm run bench -- help` lists every command and option.

## The leaderboard

`leaderboard.md` (and `leaderboard.json`) is one table per language pair, best
first. It is written at the end of every run, and rebuilt for free from any
scored run directories that used the same recordings, so a system can be added
later without rerunning the others. `run` and `score` rewrite the one in their
own directory, so give a combined one its own name with `--out`:

```
npm run bench -- leaderboard bench/results/gemini bench/results/openai-azure --out bench/results/board
```

**Score** is chrF++ against the human reference, 0 to 100, counted as 0 for any
translation that failed a pass-or-fail check (below). Every part of it is
computed. No model's opinion is in the ranking.

**Rank** is a range. Two systems the recordings cannot tell apart share their
places ("1–2") instead of being split by a difference inside the noise. A
system loses a place only to one that beat it on the paired test described
under "What it measures".

Scores are only set side by side when the same recordings, references and
version of the scoring produced them. The leaderboard refuses to mix corpus
fingerprints, and refuses scores from another benchmark version
(`version.ts`) until they are scored again, which is free.

What each system offers, as of 2026-12-13:

| System | Hears | Speaks | Told the source language | Returns |
|---|---|---|---|---|
| `gemini` | detects it | 70+ languages, Estonian, Russian, Ukrainian and English among them | no | speech and text |
| `openai` | detects it | 13 languages: English and Russian, not Estonian or Ukrainian | no | speech and text |
| `azure` | the language it is told | text in Estonian, Russian, Ukrainian, English and more | yes | text only |

A language pair a system does not offer is not run and not scored against it;
its table says "not offered". Every table scores its systems on the same
recordings: one that some system was not run on is left out for all of them,
and the table says how many were. A system's translations come from one run
directory. When systems cover different pairs there is no
table across all languages, because an average over different languages would
compare different tests.

### Where the design comes from

The long-running evaluation campaigns were read before this was built
(2026-12-13). What was taken from them:

- **The ranking is computed, not judged.** At WMT 2025 the system that led the
  automatic ranking, which was built from learned metrics, fell to the middle
  of the table under human evaluation; it had been trained against those
  metrics. A judge model is here as a column, not as the arbiter.
  ([WMT25 findings](https://aclanthology.org/2025.wmt-1.22.pdf))
- **Defined outcomes per item.** The WMT test suites and MuST-SHE write, for
  each item, what an acceptable translation contains and what a wrong one
  contains, and check for it mechanically. That is `terms` and `forbidden`.
  ([test suite](https://aclanthology.org/2024.wmt-1.28.pdf), [MuST-SHE](https://arxiv.org/pdf/2012.04955))
- **A wrong-language answer gets the lowest score**, whatever it overlaps with.
  ([Hearing to Translate](https://aclanthology.org/2026.tacl-1.89.pdf))
- **Rank ranges from paired significance tests**, as WMT publishes them.
- **Versioned scoring and a fingerprinted test set**, as sacreBLEU signatures
  and the versioned public leaderboards do.
  ([sacreBLEU](https://arxiv.org/pdf/1804.08771))

What they do that this does not yet: long unsegmented audio (IWSLT moved to it
because short clips rank latency unreliably), noisy and spontaneous speech, a
test set the vendors cannot have trained on, and human evaluation.

## What it measures

For every recording, target language, model and trial:

| Measure | What it is | Where it comes from |
|---|---|---|
| Score, 0-100 | chrF++, counted as 0 when a check failed. The ranking number | Computed |
| Checks passed | Share of translations that met every pass-or-fail check | Computed |
| Numbers kept | Share of translations holding every number the reference writes in digits. Reported, not scored | Computed |
| Meaning, 0-100 | How much of what was said reaches the listener | The judge |
| MQM, 0-100 | 100 minus weighted errors per 100 source words (minor 1, major 5, critical 25) | Arithmetic over the judge's error list |
| Fluency, 0-100 | How natural the translation is in the target language | The judge |
| chrF++ | Character and word overlap with the reference translation | Computed |
| Required terms | Share of the names and terms listed for the case that appear | Computed |
| Hearing error rate | Word error rate of the model's transcript of the speaker (character error rate for Chinese and Japanese) | Computed |
| First text | Seconds from the first input to the first translated text | Session clock |
| First audio | Seconds from the first input to the first translated audio. Empty for a system that returns text only | Session clock |
| Average lag | How far behind the speaker the translation runs | Session clock |
| Finish lag | Seconds after the recording ended that the listener finished hearing it, with audio played back in order as a phone would | Session clock |
| Speech per second | Translated speech per second of source; above 1 on a long recording means it cannot keep up | Session clock |
| Failed / Silent | Sessions that could not run, and sessions that ran and said nothing | Counts |

Every mean comes with a 95% bootstrap interval over recordings. Every pair of
variants is compared on the recordings both translated. The size of the gap is
shown with a bootstrap interval; whether it is real is decided by a paired
sign-flip test, corrected (Holm) for every comparison in the same table: each
pair of variants on each of score, checks passed and chrF++, and meaning and
MQM when there is a judge. The report prints the
p-value and says "no significant difference" at 0.05 or above. A small corpus
cannot produce a verdict at all, however one-sided it looks: one comparison
needs at least 6 recordings, the three of a two-model run without a judge need
7, the five with one need 8, and the report says so when a table is under its
minimum. The leaderboard's ranks come from the score alone, adjusted for the
number of pairs of systems.

In the row for all languages together, the unit is still the recording: its
scores in each language are averaged first, so 50 recordings in two languages
count as 50, not 100. Two variants are compared there only on the recordings
and languages both got through, so failing on the harder language does not
win a comparison. (A variant's own row in that table still averages whatever
it got through; the report says so when sessions failed.)

## Pass-or-fail checks

A check names an outcome fixed before the run and decides it mechanically: the
same translation gets the same answer on any machine, for any target language.
A translation that fails one scores 0. The report counts failures per check.

| Check | Fails when | Needs |
|---|---|---|
| Said nothing | The translation is empty | nothing |
| Wrong language | Under half of its letters are in the target language's script (less where the reference itself is full of foreign names), or none of them are | a language whose script is listed in `metrics/checks.ts` |
| Repeated the speaker | It is close to the source transcript, and closer to it than to the reference | nothing |
| Stuck in a loop | A run of four words (twelve characters in Chinese, Japanese and Thai) occurs four or more times, and at least twice more than in the reference | nothing |
| Dropped or added half | It is under half or over twice the reference's length | a reference |
| Missed a required term | A term listed for the recording is absent | `terms` in the corpus |
| Used a forbidden term | A term listed as wrong for the recording is present | `forbidden` in the corpus |

The first five apply to any corpus with no extra work, and catch the failures
this project has actually seen from live models: silence, the wrong language,
the speaker echoed back, repetition loops and dropped halves. They do not make
a public corpus a hard test. The last two are where a corpus says what matters:
the name that must survive, the word a model keeps getting wrong.

Limits, said plainly. "Wrong language" reads the script, so it catches Russian
where English was asked for and cannot tell Estonian from Finnish. Numbers are
reported but not scored, because "nineteen forty-five" for 1945 is correct and
telling the two apart takes a number grammar per language; write a number that
matters as a required term with both spellings (`"1945|nineteen forty-five"`).
"Wrong language" also fails a translation that writes in Latin letters many
names the reference transliterated (*Microsoft Windows Server* where the
reference has *Майкрософт Виндоус Сервер*) once they are over half its letters,
and is skipped where the reference is itself mostly foreign names. A silent
translation fails "said nothing" and is counted under no other check.

Required terms match anywhere in a word, which suits inflected languages when
the stem is written (`Павл` finds *Павел* and *Павла*; `Павел` misses the
second) and cannot check that a term is used correctly. A forbidden term is a
whole word, so `art` does not fail *heart* or *article*; write it with a star
to forbid every ending (`Непал*` catches *Непале*, and would catch *Непалец*).
`corpus check` warns when a reference fails the terms written for its own
recording.

The thresholds are set by reasoning and by the tests beside them, not yet by a
real model's output. After the first live run, read the "Checks failed" table
and a sample of what failed before trusting a score of 0.

## Why it is built this way

**It runs the console's own session.** The setup message and the message
parser are imported from `web/src/lib/geminiLive.ts`. "Every model" means the
allowlist in `web/src/lib/geminiModels.ts`: add a model there and the next run
includes it. OpenAI and Azure are no longer in the console, so their sessions
are written from each vendor's documentation as read on 2026-12-13.

**It plays recordings at the speed they were spoken**, in the pieces each vendor expects (the console's own
quarter second for Gemini), and keeps sending silence afterwards as an open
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

`--judge provider:model`. A judge is optional and never decides a rank: it adds
its own columns to the report and one to the leaderboard. Without it the
quality numbers are the score, the checks and chrF++.

- `anthropic:claude-opus-5-5` (needs `ANTHROPIC_API_KEY`, or `ant auth login`).
  Recommended: none of the systems under test is Anthropic's, and a judge from
  the same vendor as a system may share its blind spots.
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
- **forbidden**: words that must not appear, per target: a known mistranslation
  (`"Nepal"` for *me palvetame*), or a source-language word left untranslated.
  A whole word; end it with `*` to forbid every ending (`"Непал*"`). A
  translation containing one scores 0.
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

Implement `Engine` (`engines/engine.ts`): say which language pairs it offers,
take 16 kHz samples and a target language, and return the two transcripts, the
audio if there is any, and when each piece arrived. `engines/openaiRealtime.ts`
is the model to copy for a socket API, `engines/azureSpeech.ts` for a vendor
SDK, and `engines/fake.ts` is the smallest one. Then add it to `SYSTEMS` and
`enginesFor` in `cli.ts`. Nothing in scoring, reporting or the leaderboard
knows which vendor a record came from. Anything that makes it not like for like
with the others goes in `caveats` in `describe()`, and is printed under the
leaderboard.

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
- **Like for like.** Azure is told the language being spoken, returns text
  only, a sentence at a time, and is not reconnected if it drops a session;
  the other two detect the language, return speech, and are reconnected. On recordings in
  one language that favours Azure, and its delay and price leave out the voice
  a listener would need. The leaderboard prints this under its tables.
- **Mixed-language rooms.** Every recording has one source language. The
  July 2026 comparison on real service audio turned on speech that switched
  between Estonian and Russian; nothing here tests that until a corpus has it.
- **A test nobody trained on.** FLEURS is public and read aloud. A high score
  on it is a floor. The ranking that matters comes from recordings the vendors
  have never seen.
- **Delay as a vendor would quote it.** It is measured from this machine over
  the public API, network included. Compare it within one leaderboard.
- **Cost.** The pre-run estimate uses prices read on 2026-12-03 (Gemini) and
  2026-12-13 (OpenAI; Azure's page showed no numbers, so its figure is the
  example in Microsoft's documentation) and assumes
  translated speech for the whole recording. It leaves out the judge and any
  retried session. The bill is the truth.
- **MQM on short clips.** One major error in a ten-word sentence costs 50
  points. Read MQM across a corpus, not per recording.

## Files

| File | What it does |
|---|---|
| `cli.ts` | Commands and options |
| `corpus.ts`, `fleurs.ts` | Load and check a corpus; build one from FLEURS |
| `engines/` | The engine interface, Gemini Live, OpenAI realtime, Azure Speech, and a stand-in for tests |
| `metrics/checks.ts` | The pass-or-fail checks |
| `leaderboard.ts`, `version.ts` | Rank scored runs; the benchmark's version |
| `run.ts` | Stage one: translate, record, resume |
| `metrics/`, `judge/` | Text and timing scores; the judge, its providers and its controls |
| `score.ts`, `stats.ts` | Stage two: score, aggregate, compare |
| `report.ts` | Stage three: `report.md` |

A run directory holds `run.json` (what was run, on which commit, against which
corpus hash), `records.jsonl`, `audio/`, `judgements.jsonl`, `scores.jsonl`,
`summary.json` and `report.md`.
