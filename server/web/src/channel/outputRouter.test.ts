import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbToGain, faderToGain, HOUSE_TRIM_DB } from "../lib/audioMath";
import { OutputRouter } from "./outputRouter";

/// Just enough Web Audio to see the graph the router builds: every node
/// records what it was connected to.
class FakeNode {
  readonly out: FakeNode[] = [];
  constructor(readonly kind: string) {}
  connect(target: FakeNode): FakeNode {
    this.out.push(target);
    return target;
  }
}
class FakeGain extends FakeNode {
  gain = { value: 1 };
  constructor() {
    super("gain");
  }
}
class FakeContext {
  static last: FakeContext | null = null;
  readonly gains: FakeGain[] = [];
  readonly destination = Object.assign(new FakeNode("destination"), {
    maxChannelCount: 8,
    channelCount: 2,
    channelCountMode: "max",
    channelInterpretation: "speakers",
  });
  state = "running";
  sinkId = "";
  constructor() {
    FakeContext.last = this;
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
  addEventListener() {}
  createGain() {
    const g = new FakeGain();
    this.gains.push(g);
    return g;
  }
  createChannelMerger() {
    return new FakeNode("merger");
  }
  createMediaStreamDestination() {
    return Object.assign(new FakeNode("tap"), { stream: {} });
  }
}

beforeEach(() => {
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("document", { addEventListener() {}, removeEventListener() {} });
});
afterEach(() => vi.unstubAllGlobals());

async function routedFeed(spec: { mode: "device" | "mono" | "stereo"; base: number }) {
  const router = new OutputRouter();
  await router.init(null, 4, [spec]);
  await router.listenerStream(spec);
  const ctx = FakeContext.last!;
  const tap = ctx.gains.flatMap((g) => g.out).find((n) => n.kind === "tap");
  const fader = ctx.gains.find((g) => g.out.some((n) => n.kind === "tap"))!;
  const house = ctx.gains.find((g) => g !== fader)!;
  return { router, ctx, tap, fader, house };
}

describe("OutputRouter gain staging", () => {
  for (const spec of [
    { mode: "device" as const, base: 0 },
    { mode: "mono" as const, base: 1 },
    { mode: "stereo" as const, base: 2 },
  ]) {
    it(`trims the house and not the phones (${spec.mode})`, async () => {
      const { tap, fader, house } = await routedFeed(spec);
      expect(tap).toBeDefined();
      // fader → house trim → hardware; fader → phone tap. Nothing else.
      expect(fader.out.map((n) => n.kind).sort()).toEqual(["gain", "tap"]);
      expect(fader.out).toContain(house);
      expect(house.gain.value).toBeCloseTo(dbToGain(HOUSE_TRIM_DB), 10);
      expect(house.out.length).toBeGreaterThan(0);
      for (const n of house.out) expect(["destination", "merger"]).toContain(n.kind);
    });
  }

  it("puts the fader on the dB curve, and keeps it there for new feeds", async () => {
    const { router, fader, house } = await routedFeed({ mode: "mono", base: 0 });
    router.setVolume(0.5);
    expect(fader.gain.value).toBeCloseTo(faderToGain(0.5), 10);
    expect(house.gain.value).toBeCloseTo(dbToGain(HOUSE_TRIM_DB), 10);
    await router.listenerStream({ mode: "mono", base: 1 });
    const second = FakeContext.last!.gains.filter((g) => g.out.some((n) => n.kind === "tap"))[1]!;
    expect(second.gain.value).toBeCloseTo(faderToGain(0.5), 10);
  });
});
