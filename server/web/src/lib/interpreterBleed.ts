/// Noticing that the console's input channel is carrying TWO voices.
///
/// The church runs a human stage interpreter alongside this console —
/// consecutive interpretation, Estonian and Russian, one sentence each. On
/// 2026-08-30 the interpreter's channel was summed into the mix feeding the
/// console for most of the service, so the engine translated the interpreter
/// as well as the speaker: every line came out twice, half of it a
/// translation of a translation. The sound team found it by pulling a fader,
/// minutes after listeners had started asking each other what was wrong. The
/// console watched the whole thing happen and said nothing.
///
/// That fader is the diagnosis. This was electrical — a channel summed into
/// the send, which docs/OPERATOR-NOTES.md already tells the desk to avoid by
/// sending an aux carrying only the speaker's mic — not the interpreter's
/// amplified voice arriving through the air at the pulpit capsule. So the fix
/// is a routing change somebody has to make at the desk, and the only thing
/// missing was anyone knowing in time.
///
/// THIS FILE ONLY WATCHES. Nothing here touches capture, the gate, or the
/// socket. A level gate knows how LOUD, never WHO, and the interpreter — close
/// to a mic and amplified — is usually the louder of the two, so any automatic
/// response that raised a floor would cut the speaker first. The output of
/// this module is a sentence for the operator to read.
///
/// # What it watches, and what it cannot see
///
/// The Live setup already asks for `inputAudioTranscription`, and the channel
/// already parses it into `{ kind: "inputDelta" }` — it is the recognizer's
/// transcript of what went IN, paid for on every session and, until now,
/// dropped on the floor. When two languages are on the channel, that transcript
/// carries both, in alternating runs.
///
/// Telling Estonian from Russian in general is language identification. Telling
/// Latin script from Cyrillic script is a codepoint range, and for the pair
/// this church actually runs that is the whole problem: Estonian is Latin,
/// Russian is Cyrillic, and the transcript flips alphabet every time the
/// microphone changes hands.
///
/// It is blind to an interpreter working between two Latin-script languages
/// (Estonian and English, Estonian and Finnish). That is a real gap and not
/// worth papering over with a general language-ID heuristic: this detector's
/// value is that it is never wrong about what it saw.
///
/// # Why not the other signal — repeated output lines
///
/// The obvious second signature is the output repeating itself: the console
/// translates a sentence, the interpreter says the same thing aloud, the
/// console translates that too, and two near-identical lines land a beat apart
/// in `captionBuffer`. It was considered and NOT built, because it needs a
/// similarity threshold, and there is no recorded service to tune one against
/// — only the report that a single repeat per service is normal and benign.
/// The register it would run in is preaching, which repeats deliberately
/// ("He is faithful. He is faithful."), and its false alarm tells a sound team
/// to pull a fader on a working channel. An untuned detector that can silence
/// the speaker is worse than a blind spot; the blind spot is at least honest.
/// If somebody records a service that has the fault, tune it then.

/// The two alphabets this can tell apart. Anything else — digits, punctuation,
/// Greek, CJK — is skipped rather than guessed at.
export type Script = "latin" | "cyrillic";

/// Latin letters including the Latin-1 and Extended-A ranges, so Estonian
/// õ ä ö ü š ž count as letters rather than as run-breaking punctuation. The
/// two gaps skip × (U+00D7) and ÷ (U+00F7), which sit inside the letter block.
/// Written as escapes, not as literal letters: these are codepoint ranges, and
/// a range spelled with real characters is one editor away from silently
/// covering something else.
const LATIN_LETTER = /[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F]/;
/// The Cyrillic block. Russian and Ukrainian both live here.
const CYRILLIC_LETTER = /[\u0400-\u04FF]/;

function scriptOf(ch: string): Script | null {
  if (LATIN_LETTER.test(ch)) return "latin";
  if (CYRILLIC_LETTER.test(ch)) return "cyrillic";
  return null;
}

/// How many letters of the other alphabet make a RUN rather than a borrowed
/// word. Roughly two words: a name, a place, or a transliterated term dropped
/// into a sermon does not reach it, and neither does a recognizer's one-word
/// misfire on a noisy consonant. A sentence of interpretation passes it long
/// before it is finished.
export const SCRIPT_RUN_LETTERS = 12;

/// How far back a switch counts, and how many switches inside that window are
/// the alarm.
///
/// These two numbers together ARE the hysteresis, and they are chosen against
/// the cadence of consecutive interpretation rather than picked round. The
/// interpreter takes over every sentence or every paragraph — call it ten
/// seconds at the fast end and forty-five at the slow end — so four switches
/// need a window of at least four times the slow cadence to be reachable at
/// all. Four minutes reaches it: sentence-by-sentence interpretation trips
/// this inside a minute, paragraph-by-paragraph inside three.
///
/// Going the other way, a monolingual service has to produce four sustained
/// runs of a second alphabet in four minutes to false-alarm — a preacher
/// reading two Russian passages with Estonian commentary between them would do
/// it, and nothing shorter will. One quoted verse is two switches, which is
/// under the bar on purpose: a single crossing per service was measured as
/// ordinary, and a console that cries wolf is a console nobody reads.
export const SWITCH_WINDOW_MS = 240_000;
export const SWITCH_ALARM = 4;

/// The running observation. Immutable, folded forward one transcript delta at
/// a time — the same shape as `spokenAudio.ts`, and for the same reason: this
/// is telemetry the operator will act on, so it has to be testable without a
/// socket or a service.
export interface ScriptSwitches {
  /// The alphabet the input has settled into, or null before the first run has
  /// been long enough to establish one. The first run is NOT a switch; it is
  /// the console learning what language it is listening to.
  settled: Script | null;
  /// A candidate run of the other alphabet, and how far it has got. Reset the
  /// moment a letter of the settled alphabet arrives, so a foreign word inside
  /// a sentence can never accumulate across the sentence.
  pending: Script | null;
  pendingLetters: number;
  /// When each established switch happened, oldest first, pruned to the window.
  atMs: readonly number[];
}

export const NO_SCRIPT_SWITCHES: ScriptSwitches = {
  settled: null,
  pending: null,
  pendingLetters: 0,
  atMs: [],
};

const withinWindow = (atMs: readonly number[], nowMs: number): number[] =>
  atMs.filter((t) => t > nowMs - SWITCH_WINDOW_MS);

/// Fold one delta of the source transcript in.
///
/// Letter by letter rather than by whole delta: a delta is whatever fragment
/// the recognizer emitted, often a partial word and sometimes straddling the
/// handover, so classifying the delta as a unit would put the switch in the
/// wrong place or miss it entirely.
export function noteSourceText(
  prior: ScriptSwitches,
  text: string,
  atMs: number,
): ScriptSwitches {
  let { settled, pending, pendingLetters } = prior;
  let switches = prior.atMs;

  for (const ch of text) {
    const script = scriptOf(ch);
    if (script === null) continue;
    if (script === settled) {
      pending = null;
      pendingLetters = 0;
      continue;
    }
    if (script !== pending) {
      pending = script;
      pendingLetters = 0;
    }
    pendingLetters += 1;
    if (pendingLetters < SCRIPT_RUN_LETTERS) continue;
    // Long enough to be somebody speaking, not a borrowed word.
    if (settled !== null) switches = [...switches, atMs];
    settled = script;
    pending = null;
    pendingLetters = 0;
  }

  // Pruned here as well as on read, so a three-hour service cannot grow the
  // list without bound.
  return { settled, pending, pendingLetters, atMs: withinWindow(switches, atMs) };
}

/// What the console should say, or null when there is nothing to report.
///
/// Takes the clock rather than reading it, so this is a LIVE condition and not
/// a verdict passed once: the same fold read two minutes later reports fewer
/// switches, and reports nothing at all once the desk has been fixed and the
/// window has emptied. That does mean the line lingers for up to the window
/// after the last switch — which is the honest reading of "the last four
/// minutes", and much safer than a line that flickers off between sentences.
///
/// Written in PRODUCT.md's register: what is true, then the specific thing to
/// do about it. It names the desk send because the desk send is the fix; the
/// console has nothing it can helpfully change on its own.
export function interpreterBleedWarning(state: ScriptSwitches, nowMs: number): string | null {
  const recent = withinWindow(state.atMs, nowMs).length;
  if (recent < SWITCH_ALARM) return null;
  return (
    `Source transcript is alternating Latin and Cyrillic (${recent} changes in the last ` +
    `${Math.round(SWITCH_WINDOW_MS / 60_000)} min) — the input channel appears to carry two ` +
    `voices. The desk send should carry the speaker's mic alone.`
  );
}
