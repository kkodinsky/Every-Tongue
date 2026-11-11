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

/// The PCM path, with enough of a context to schedule on: a clock the test
/// moves, and a record of every buffer that was actually started.
class PlayingContext extends FakeContext {
  currentTime = 0;
  sampleRate = 48_000;
  readonly started: number[] = [];
  createBuffer(_channels: number, length: number, rate: number) {
    return { duration: length / rate, getChannelData: () => new Float32Array(length) };
  }
  createBufferSource() {
    const started = this.started;
    return Object.assign(new FakeNode("source"), {
      buffer: null as unknown,
      onended: null as unknown,
      start: (at: number) => void started.push(at),
      disconnect() {},
    });
  }
}

describe("OutputRouter when the output stops playing", () => {
  const spec = { mode: "mono" as const, base: 0 };
  const chunk = () => new Float32Array(48_000 / 4).fill(0.1); // 250 ms
  const flush = async () => {
    for (let i = 0; i < 80; i += 1) await Promise.resolve();
  };

  let router: OutputRouter;
  let ctx: PlayingContext;
  let errors: string[];
  let wall: number;

  beforeEach(async () => {
    vi.stubGlobal("AudioContext", PlayingContext);
    wall = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    router = new OutputRouter();
    errors = [];
    router.onError = (m) => errors.push(m);
    await router.init(null, 4, [spec]);
    ctx = FakeContext.last as PlayingContext;
  });
  afterEach(() => vi.restoreAllMocks());

  /// One chunk every 250 ms of wall time; the audio clock moves only if told to.
  const play = async (chunks: number, clockRuns: boolean) => {
    const counted: boolean[] = [];
    for (let i = 0; i < chunks; i += 1) {
      wall += 250;
      if (clockRuns) ctx.currentTime += 0.25;
      counted.push(router.schedulePcm(chunk(), 48_000, spec));
      await flush();
    }
    return counted;
  };

  it("plays everything while the clock runs, however far ahead the queue is", async () => {
    // Four chunks a tick against a clock moving at real time: the queue runs
    // well ahead, and that is the translator being fast, not a fault.
    for (let i = 0; i < 40; i += 1) {
      wall += 250;
      ctx.currentTime += 0.25;
      for (let n = 0; n < 4; n += 1) router.schedulePcm(chunk(), 48_000, spec);
      await flush();
    }
    expect(ctx.started).toHaveLength(160);
    expect(errors).toEqual([]);
  });

  /// THE ONE THAT MATTERS. A suspended device used to take every chunk onto a
  /// queue that all played, minutes late, when it came back.
  it("drops audio while the device is suspended, and says so once", async () => {
    ctx.state = "suspended";
    const counted = await play(12, false);

    expect(ctx.started).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("not playing");
    // Not reported as spoken once the router knows: no "Flowing" over silence.
    expect(counted.slice(1).every((c) => c === false)).toBe(true);
  });

  /// A window nobody has clicked: the browser leaves resume() pending until
  /// somebody does. Every chunk used to queue behind that one await and be
  /// scheduled in a single burst when it settled.
  it("does not queue behind a resume the browser will not grant yet", async () => {
    vi.useFakeTimers();
    try {
      let allow: () => void = () => {};
      ctx.state = "suspended";
      ctx.resume = () =>
        new Promise<void>((resolve) => {
          allow = () => {
            ctx.state = "running";
            resolve();
          };
        });
      for (let i = 0; i < 40; i += 1) {
        wall += 250;
        router.schedulePcm(chunk(), 48_000, spec);
        await vi.advanceTimersByTimeAsync(250);
      }
      expect(ctx.started).toEqual([]);
      expect(errors).toHaveLength(1);

      allow(); // somebody clicks the window
      ctx.currentTime += 0.25;
      wall += 250;
      router.schedulePcm(chunk(), 48_000, spec);
      await vi.advanceTimersByTimeAsync(250);

      // One chunk, on time — not the ten seconds that arrived while it waited.
      expect(ctx.started).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops audio when the clock stops without the device saying so", async () => {
    await play(4, true);
    const before = ctx.started.length;
    await play(20, false); // five seconds of wall time, clock frozen

    // The first two seconds are indistinguishable from a healthy device.
    expect(ctx.started.length).toBeLessThan(before + 12);
    expect(errors).toHaveLength(1);
  });

  it("picks up again on time when the device comes back", async () => {
    ctx.state = "suspended";
    await play(40, false); // ten seconds of audio that never played
    ctx.state = "running";
    const counted = await play(4, true);

    expect(ctx.started.length).toBeGreaterThan(0);
    // Scheduled at the clock, not ten seconds behind it.
    expect(Math.max(...ctx.started) - ctx.currentTime).toBeLessThan(1);
    expect(counted[counted.length - 1]).toBe(true);
    expect(errors).toHaveLength(1);
  });
});
