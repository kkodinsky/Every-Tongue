import { describe, expect, it } from "vitest";
import {
  interpreterBleedWarning,
  NO_SCRIPT_SWITCHES,
  noteSourceText,
  SWITCH_ALARM,
  SWITCH_WINDOW_MS,
  type ScriptSwitches,
} from "./interpreterBleed";

// Estonian and Russian, the pair this church actually runs. Long enough to
// clear SCRIPT_RUN_LETTERS, because that threshold is the point of the design.
const ET = "Jumal on truu ja tema arm kestab igavesti";
const RU = "Бог верен и милость его пребывает вовеки";

/// Speech at a fixed cadence, alternating the way a consecutive interpreter
/// does: speaker, interpreter, speaker, interpreter.
function interpretedService(turns: number, cadenceMs: number, startMs = 1_000_000): ScriptSwitches {
  let state = NO_SCRIPT_SWITCHES;
  for (let i = 0; i < turns; i++) {
    state = noteSourceText(state, i % 2 === 0 ? ET : RU, startMs + i * cadenceMs);
  }
  return state;
}

describe("noteSourceText", () => {
  it("treats the first run as the language, not as a switch", () => {
    // The console has to learn what it is listening to before anything can be
    // a change from it — otherwise every session would open on one free switch.
    const state = noteSourceText(NO_SCRIPT_SWITCHES, ET, 1_000);
    expect(state.settled).toBe("latin");
    expect(state.atMs).toEqual([]);
  });

  it("records a switch when the transcript changes alphabet", () => {
    let state = noteSourceText(NO_SCRIPT_SWITCHES, ET, 1_000);
    state = noteSourceText(state, RU, 9_000);
    expect(state.settled).toBe("cyrillic");
    expect(state.atMs).toEqual([9_000]);
  });

  it("ignores a borrowed word — a run under the threshold is not a switch", () => {
    // A Russian name inside an Estonian sentence, which is ordinary in this
    // congregation and must never count. The whole sentence arrives as one
    // delta, exactly as the recognizer emits it.
    let state = noteSourceText(NO_SCRIPT_SWITCHES, ET, 1_000);
    state = noteSourceText(state, "ja siis ütles Иван meile", 9_000);
    expect(state.settled).toBe("latin");
    expect(state.atMs).toEqual([]);
  });

  it("does not let separated foreign words accumulate into a run", () => {
    // Four short Cyrillic words scattered through Estonian add up to more than
    // the threshold in total. They are not a run, and the pending count is
    // reset by every letter of the settled alphabet in between.
    let state = noteSourceText(NO_SCRIPT_SWITCHES, ET, 1_000);
    state = noteSourceText(state, "ta luges Иван ja Мария ja Пётр ja Анна nimed", 9_000);
    expect(state.settled).toBe("latin");
    expect(state.atMs).toEqual([]);
  });

  it("finds a switch that straddles two deltas", () => {
    // Deltas are recognizer fragments, not words or sentences: the handover
    // lands mid-delta as often as not, so the fold has to be per letter.
    let state = noteSourceText(NO_SCRIPT_SWITCHES, ET, 1_000);
    state = noteSourceText(state, " Бог ве", 9_000);
    expect(state.atMs).toEqual([]); // 6 Cyrillic letters: not yet a run
    state = noteSourceText(state, "рен и милость", 9_400);
    expect(state.settled).toBe("cyrillic");
    expect(state.atMs).toEqual([9_400]);
  });

  it("skips digits, punctuation and other scripts rather than guessing", () => {
    const state = noteSourceText(NO_SCRIPT_SWITCHES, "— 1 Kor 13:4, «…» ἀγάπη", 1_000);
    // "Kor" is three Latin letters, under the run threshold, so nothing settles.
    expect(state.settled).toBeNull();
    expect(state.atMs).toEqual([]);
  });

  it("drops switches older than the window as it folds", () => {
    // Bounded, so a three-hour service cannot grow the list. The late delta is
    // the same alphabet the service settled into, so it adds no switch of its
    // own and what is left is only what the pruning did.
    let state = interpretedService(6, 20_000);
    expect(state.settled).toBe("cyrillic");
    expect(state.atMs.length).toBe(5);
    state = noteSourceText(state, RU, 1_000_000 + SWITCH_WINDOW_MS + 200_000);
    expect(state.atMs).toEqual([]);
  });
});

describe("interpreterBleedWarning", () => {
  it("stays quiet through a monolingual service", () => {
    let state = NO_SCRIPT_SWITCHES;
    for (let i = 0; i < 40; i++) state = noteSourceText(state, ET, 1_000_000 + i * 5_000);
    expect(interpreterBleedWarning(state, 1_200_000)).toBeNull();
  });

  it("stays quiet through a quoted passage in the other language", () => {
    // Out and back: two switches. Under the bar on purpose — a single crossing
    // per service was measured as ordinary.
    let state = noteSourceText(NO_SCRIPT_SWITCHES, ET, 1_000_000);
    state = noteSourceText(state, RU, 1_030_000);
    state = noteSourceText(state, ET, 1_060_000);
    expect(state.atMs.length).toBe(2);
    expect(interpreterBleedWarning(state, 1_060_000)).toBeNull();
  });

  it("raises the alarm on sentence-by-sentence interpretation inside a minute", () => {
    const state = interpretedService(SWITCH_ALARM + 1, 10_000);
    const warning = interpreterBleedWarning(state, 1_040_000);
    expect(warning).not.toBeNull();
    expect(warning).toContain("two");
    // It has to name the fix, not just the fault: the console can do nothing
    // about this itself, and the operator is at a desk that can.
    expect(warning).toContain("desk send");
  });

  it("raises the alarm on slow paragraph-by-paragraph interpretation too", () => {
    // 45 s a turn is the slow end of consecutive interpretation, and the window
    // is sized so this is still reachable rather than only fast handovers.
    const state = interpretedService(SWITCH_ALARM + 1, 45_000);
    expect(interpreterBleedWarning(state, 1_180_000)).not.toBeNull();
  });

  it("needs SWITCH_ALARM switches, not one fewer", () => {
    const state = interpretedService(SWITCH_ALARM, 10_000);
    expect(state.atMs.length).toBe(SWITCH_ALARM - 1);
    expect(interpreterBleedWarning(state, 1_030_000)).toBeNull();
  });

  it("clears itself once the desk has been fixed and the window has emptied", () => {
    // The verdict is a live condition read against the clock, not a judgement
    // passed at the moment it fired: the same fold reports nothing later.
    const state = interpretedService(SWITCH_ALARM + 1, 10_000);
    expect(interpreterBleedWarning(state, 1_040_000)).not.toBeNull();
    expect(interpreterBleedWarning(state, 1_040_000 + SWITCH_WINDOW_MS + 1)).toBeNull();
  });

  it("reports how many changes it actually saw", () => {
    const state = interpretedService(7, 10_000);
    expect(interpreterBleedWarning(state, 1_060_000)).toContain("6 changes");
  });
});
