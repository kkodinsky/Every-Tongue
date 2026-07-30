import { describe, expect, it } from "vitest";
import { TEST_TONE_SECONDS, makeToneWav } from "./testTone";

describe("test tone", () => {
  it("defaults to a beep long enough to walk-verify (>= 2 s)", () => {
    // Field-requested: 0.6 s was over before the operator's attention reached
    // the interface. If someone shortens this, the test says why it was long.
    expect(TEST_TONE_SECONDS).toBeGreaterThanOrEqual(2);
  });

  it("emits a WAV whose data chunk matches the default duration", () => {
    const wav = makeToneWav();
    const view = new DataView(wav);
    // 16 kHz mono 16-bit: duration * 16000 samples * 2 bytes, after a 44-byte
    // header. The header's data-size field must agree with the buffer.
    const expectedData = Math.floor(16000 * TEST_TONE_SECONDS) * 2;
    expect(wav.byteLength).toBe(44 + expectedData);
    expect(view.getUint32(40, true)).toBe(expectedData);
  });

  it("fades in and out so the beep does not click on a PA", () => {
    const wav = makeToneWav();
    const view = new DataView(wav);
    const first = Math.abs(view.getInt16(44, true));
    const last = Math.abs(view.getInt16(wav.byteLength - 2, true));
    expect(first).toBeLessThan(200);
    expect(last).toBeLessThan(200);
  });
});
