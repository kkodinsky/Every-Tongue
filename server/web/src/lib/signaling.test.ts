import { describe, expect, it, vi } from "vitest";
import {
  connectionAction,
  generateHostSecret,
  generatePeerId,
  generateRoomCode,
  isValidHostSecret,
  isValidRoomCode,
  normalizeRoomCode,
  rateLimitWaitMs,
  ROOM_CODE_LENGTH,
  SignalClient,
  SignalError,
} from "./signaling";

const ok = (body: unknown) =>
  vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    void init;
    return new Response(JSON.stringify(body), { status: 200 });
  });

describe("room codes", () => {
  it("generates a code of the published length", () => {
    expect(generateRoomCode(() => 0)).toHaveLength(ROOM_CODE_LENGTH);
  });

  // Codes get read aloud across a room and typed on a phone; look-alike
  // characters turn into support calls.
  it("never emits characters that are confused when read aloud", () => {
    const codes = Array.from({ length: 200 }, () => generateRoomCode());
    for (const ch of codes.join("")) {
      expect("IOSZUV012".includes(ch)).toBe(false);
    }
  });

  it("stays in range when the random source returns its exclusive upper bound", () => {
    // Math.random() never returns 1, but a stubbed or hostile source might, and
    // an out-of-range index would silently produce "undefined" in the code.
    expect(generateRoomCode(() => 1)).toMatch(/^[A-Z0-9]{6}$/);
  });

  it("accepts what an operator actually types", () => {
    const code = generateRoomCode(() => 0);
    expect(normalizeRoomCode(code.toLowerCase())).toBe(code);
    expect(normalizeRoomCode(`  ${code}  `)).toBe(code);
    expect(normalizeRoomCode(`${code.slice(0, 3)}-${code.slice(3)}`)).toBe(code);
  });

  it("rejects wrong lengths and confusable characters", () => {
    expect(normalizeRoomCode("ABC")).toBeNull();
    expect(normalizeRoomCode("ABCDEFGH")).toBeNull();
    expect(normalizeRoomCode("ABCDE0")).toBeNull(); // 0 is not in the alphabet
    expect(isValidRoomCode("AAAAAA")).toBe(true);
  });
});

describe("peer ids", () => {
  it("is hex and long enough not to collide within a service", () => {
    expect(generatePeerId()).toMatch(/^[0-9a-f]{16}$/);
  });

  it("differs between joins", () => {
    const ids = new Set(Array.from({ length: 100 }, () => generatePeerId()));
    expect(ids.size).toBeGreaterThan(90);
  });
});

/// The room code is on a door sign; this is what actually authorizes the
/// console. It has to be long enough to be unguessable and shaped so the
/// server's HOST_PATTERN accepts it.
describe("host secrets", () => {
  it("is 16 bytes of hex", () => {
    expect(generateHostSecret()).toMatch(/^[0-9a-f]{32}$/);
  });

  it("never repeats", () => {
    const secrets = new Set(Array.from({ length: 100 }, () => generateHostSecret()));
    expect(secrets.size).toBe(100);
  });

  // The validator mirrors the server's HOST_PATTERN, which cannot import it.
  // Feeding the generator through it is what keeps the two from drifting: a
  // generator the validator refuses would make every stored secret look edited.
  it("mints secrets its own validator accepts", () => {
    expect(isValidHostSecret(generateHostSecret())).toBe(true);
  });

  it("refuses anything too short, or outside hex/base64url, to be one", () => {
    for (const bad of ["", "short", "has spaces in it and is long enough", "x".repeat(129)]) {
      expect(isValidHostSecret(bad), bad).toBe(false);
    }
    expect(isValidHostSecret("A-Za-z0-9_-ok-base64url-shape")).toBe(true);
  });
});

/// A 429 means the room is busy, not that this phone's join failed. The page
/// leans on this to wait instead of spending a reconnect rung.
describe("rateLimitWaitMs", () => {
  it("returns the server's Retry-After when it sent one", () => {
    expect(rateLimitWaitMs(new SignalError("busy", "rate_limited", 7000), 10_000)).toBe(7000);
  });

  it("falls back when the server gave no figure", () => {
    expect(rateLimitWaitMs(new SignalError("busy", "rate_limited"), 10_000)).toBe(10_000);
    // A 429 whose body never arrived still reads as a throttle.
    expect(rateLimitWaitMs(new SignalError("busy", "http_429"), 10_000)).toBe(10_000);
  });

  it("is null for anything that is not a throttle", () => {
    expect(rateLimitWaitMs(new SignalError("down", "store_error"), 10_000)).toBeNull();
    expect(rateLimitWaitMs(new Error("network"), 10_000)).toBeNull();
    expect(rateLimitWaitMs("nope", 10_000)).toBeNull();
  });
});

describe("SignalClient", () => {
  it("posts an offer under the listener's peer id", async () => {
    const fetcher = ok({});
    await new SignalClient("/api/signal", fetcher).sendOffer("ABCDEF", "peer1", "v=0");
    const [, init] = fetcher.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      action: "offer",
      room: "ABCDEF",
      peer: "peer1",
      sdp: "v=0",
    });
  });

  it("returns pending offers for the console", async () => {
    const fetcher = ok({ offers: [{ peer: "a", sdp: "v=0" }] });
    const offers = await new SignalClient("/api/signal", fetcher).pullOffers("ABCDEF");
    expect(offers).toEqual([{ peer: "a", sdp: "v=0" }]);
  });

  it("drops malformed offer entries rather than handing back junk", async () => {
    const fetcher = ok({ offers: [{ peer: "a" }, { sdp: "v=0" }, { peer: "b", sdp: "v=1" }, 7] });
    const offers = await new SignalClient("/api/signal", fetcher).pullOffers("ABCDEF");
    expect(offers).toEqual([{ peer: "b", sdp: "v=1" }]);
  });

  it("treats an absent offers array as nobody waiting", async () => {
    const fetcher = ok({});
    expect(await new SignalClient("/api/signal", fetcher).pullOffers("ABCDEF")).toEqual([]);
  });

  it("returns null while the console has not answered yet", async () => {
    const fetcher = ok({ sdp: null });
    expect(await new SignalClient("/api/signal", fetcher).pullAnswer("ABCDEF", "p")).toBeNull();
  });

  it("returns the answer once it lands", async () => {
    const fetcher = ok({ sdp: "v=0" });
    expect(await new SignalClient("/api/signal", fetcher).pullAnswer("ABCDEF", "p")).toBe("v=0");
  });

  // An unprovisioned store is the one failure an operator can fix, so it must
  // stay distinguishable rather than collapsing into a generic error.
  it("surfaces an unconfigured store as its own actionable error", async () => {
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify({ error: "not_configured" }), { status: 501 }),
    );
    const client = new SignalClient("/api/signal", fetcher);
    await expect(client.pullOffers("ABCDEF")).rejects.toMatchObject({
      code: "not_configured",
      message: expect.stringContaining("not configured"),
    });
  });

  // Regression: the default fetcher used to be `= fetch`, which detaches the
  // function from `window` and makes a real browser throw "Illegal invocation".
  // Every other test injects a fake, so only this one exercises the default.
  it("calls the global fetch with its binding intact when none is injected", async () => {
    const spy = vi.fn(async function (this: unknown) {
      expect(this === undefined || this === globalThis).toBe(true);
      return new Response(JSON.stringify({ offers: [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", spy);
    await expect(new SignalClient().pullOffers("ABCDEF")).resolves.toEqual([]);
    expect(spy).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("reports a code even when the server sends no JSON body", async () => {
    const fetcher = vi.fn(async () => new Response("gateway timeout", { status: 504 }));
    const client = new SignalClient("/api/signal", fetcher);
    await expect(client.sendOffer("ABCDEF", "p", "v=0")).rejects.toBeInstanceOf(SignalError);
    await expect(client.sendOffer("ABCDEF", "p", "v=0")).rejects.toMatchObject({
      code: "http_504",
    });
  });

  it("carries the server's Retry-After on a throttle, in milliseconds", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429,
          headers: { "Retry-After": "12" },
        }),
    );
    const client = new SignalClient("/api/signal", fetcher);
    await expect(client.pullAnswer("ABCDEF", "p")).rejects.toMatchObject({
      code: "rate_limited",
      retryAfterMs: 12_000,
    });
  });

  it("leaves the wait undefined when a 429 names none", async () => {
    const fetcher = vi.fn(async () => new Response("", { status: 429 }));
    const client = new SignalClient("/api/signal", fetcher);
    await expect(client.pullAnswer("ABCDEF", "p")).rejects.toMatchObject({
      code: "http_429",
      retryAfterMs: undefined,
    });
  });

  it("claims a room under the console's secret", async () => {
    const fetcher = ok({ ok: true });
    await new SignalClient("/api/signal", fetcher).claimRoom("ABCDEF", "s3cret");
    const [, init] = fetcher.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      action: "claim-room",
      room: "ABCDEF",
      host: "s3cret",
    });
  });

  it("releases a room under the same secret", async () => {
    const fetcher = ok({ ok: true, released: true });
    await new SignalClient("/api/signal", fetcher).releaseRoom("ABCDEF", "s3cret");
    const [, init] = fetcher.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      action: "release-room",
      room: "ABCDEF",
      host: "s3cret",
    });
  });

  // The server refuses a claimed room without it, so every console-side action
  // has to carry it — and none of the phone-side ones ever does.
  it("presents the secret on every console action", async () => {
    const fetcher = ok({ offers: [] });
    const client = new SignalClient("/api/signal", fetcher);
    await client.pullOffers("ABCDEF", "s3cret");
    await client.sendAnswer("ABCDEF", "p", "v=0", "s3cret");
    await client.publishFeeds("ABCDEF", [{ code: "et", name: "Estonian" }], "s3cret");
    for (const [, init] of fetcher.mock.calls) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ host: "s3cret" });
    }
  });

  it("sends no host field when none is given", async () => {
    const fetcher = ok({ offers: [] });
    await new SignalClient("/api/signal", fetcher).pullOffers("ABCDEF");
    const [, init] = fetcher.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ action: "pull-offers", room: "ABCDEF" });
  });
});

describe("connectionAction", () => {
  it("settles on connected, even before the live panel is up", () => {
    // This is the event that raises the live panel, so gating it on already
    // being there would mean it never fires at all.
    expect(connectionAction("connected", false)).toBe("settled");
    expect(connectionAction("connected", true)).toBe("settled");
  });

  it("watches a disconnect rather than rebuilding on it", () => {
    // WebRTC reports "disconnected" for a couple of lost packets as readily as
    // for a dead candidate pair. Rebuilding on sight would tear down a
    // connection that was about to come back by itself.
    expect(connectionAction("disconnected", true)).toBe("watch");
  });

  it("rebuilds a connection that is gone", () => {
    expect(connectionAction("failed", true)).toBe("rebuild");
    expect(connectionAction("closed", true)).toBe("rebuild");
  });

  it("leaves a join in progress alone", () => {
    // A first join owns its own status line and its own 25-second timeout;
    // a rebuild ladder running underneath it would fight both.
    expect(connectionAction("new", true)).toBe("ignore");
    expect(connectionAction("connecting", true)).toBe("ignore");
  });

  it("rebuilds nothing for a phone that is not listening", () => {
    // The congregant who tapped Leave, or never joined. A page that quietly
    // reconnected them would be putting a sermon back in a pocket.
    for (const state of ["disconnected", "failed", "closed", "new"] as const) {
      expect(connectionAction(state, false)).toBe("ignore");
    }
  });
});
