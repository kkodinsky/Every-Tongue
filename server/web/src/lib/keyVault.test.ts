import { describe, expect, it } from "vitest";
import {
  KDF_ITERATIONS,
  MIN_PASSPHRASE_LENGTH,
  openKeys,
  passphraseProblem,
  sealKeys,
} from "./keyVault";

const payload = {
  keys: [{ id: "k1", name: "Main", key: "AIzaSyTOTALLY-not-real" }],
  selectedId: "k1",
};
const PASS = "seven candles in the vestry";

describe("keyVault", () => {
  it("gives back exactly what was sealed", async () => {
    const sealed = await sealKeys(PASS, payload);
    expect(sealed).not.toContain("AIzaSyTOTALLY-not-real");
    await expect(openKeys(PASS, sealed)).resolves.toEqual(payload);
  });

  it("refuses the wrong passphrase", async () => {
    const sealed = await sealKeys(PASS, payload);
    await expect(openKeys("seven candles in the vestries", sealed)).resolves.toBeNull();
  });

  it("refuses a tampered blob rather than decrypting something plausible", async () => {
    // AES-GCM authenticates, which is the whole reason it is the mode here: a
    // row someone else wrote must not be able to hand this console a key.
    const sealed = await sealKeys(PASS, payload);
    const envelope = JSON.parse(sealed) as { data: string };
    const flipped = envelope.data.slice(0, -4) + (envelope.data.endsWith("A") ? "B" : "A") + "===";
    await expect(
      openKeys(PASS, JSON.stringify({ ...envelope, data: flipped })),
    ).resolves.toBeNull();
  });

  it("seals the same keys to different bytes every time", async () => {
    // Fresh salt and iv per seal, so the stored row says nothing about whether
    // the keys actually changed.
    const a = await sealKeys(PASS, payload);
    const b = await sealKeys(PASS, payload);
    expect(a).not.toBe(b);
    await expect(openKeys(PASS, b)).resolves.toEqual(payload);
  });

  it("fails closed on junk, on a future format, and on an absurd work factor", async () => {
    await expect(openKeys(PASS, "not json")).resolves.toBeNull();
    await expect(openKeys(PASS, JSON.stringify({ v: 2 }))).resolves.toBeNull();
    // A hostile row must not be able to spend a minute of this laptop's CPU.
    const sealed = JSON.parse(await sealKeys(PASS, payload)) as Record<string, unknown>;
    await expect(
      openKeys(PASS, JSON.stringify({ ...sealed, kdf: 500_000_000 })),
    ).resolves.toBeNull();
  });

  it("carries its own work factor so it can be raised later", async () => {
    const sealed = JSON.parse(await sealKeys(PASS, payload)) as { kdf: number };
    expect(sealed.kdf).toBe(KDF_ITERATIONS);
    expect(KDF_ITERATIONS).toBeGreaterThanOrEqual(600_000);
  });

  it("asks for length rather than for a capital and a digit", () => {
    expect(passphraseProblem("short")).toContain(String(MIN_PASSPHRASE_LENGTH));
    expect(passphraseProblem("Church1!")).not.toBeNull();
    expect(passphraseProblem("seven candles in the vestry")).toBeNull();
  });
});

/// The same Estonian phrase, typed on a Mac (composed ü) and pasted from a
/// source that decomposes it (u + combining diaeresis). Identical on screen;
/// different bytes. Both must open the other's blob, or a church that typed
/// its passphrase on one laptop is told it is wrong on the next.
it("opens under a passphrase whose accents were composed differently", async () => {
  const composed = "k\u00fcmme k\u00fc\u00fcnalt altaril";
  const decomposed = composed.normalize("NFD");
  expect(decomposed).not.toBe(composed);
  const payload = { keys: [{ id: "k1", label: "Main", key: "AIza-main" }], selectedId: "k1" };
  const sealed = await sealKeys(composed, payload);
  expect(await openKeys(decomposed, sealed)).toEqual(payload);
});

describe("keyVault wifi", () => {
  it("carries the church wifi sealed alongside the keys", async () => {
    const withWifi = { ...payload, wifi: { ssid: "Church Guest", password: "psalm 23 " } };
    const sealed = await sealKeys(PASS, withWifi);
    expect(sealed).not.toContain("psalm 23");
    expect(sealed).not.toContain("Church Guest");
    await expect(openKeys(PASS, sealed)).resolves.toEqual(withWifi);
    // No wifi on the sheet is an opinion too, and survives the round trip.
    await expect(openKeys(PASS, await sealKeys(PASS, { ...payload, wifi: null }))).resolves.toEqual(
      { ...payload, wifi: null },
    );
  });

  it("leaves wifi undefined for a blob sealed before wifi travelled", async () => {
    const opened = await openKeys(PASS, await sealKeys(PASS, payload));
    expect(opened).not.toBeNull();
    expect("wifi" in opened!).toBe(false);
  });

  it("reads a malformed wifi entry as none rather than refusing the keys", async () => {
    const odd = { ...payload, wifi: { ssid: 7, password: "x" } } as unknown as typeof payload;
    const opened = await openKeys(PASS, await sealKeys(PASS, odd));
    expect(opened).toEqual({ ...payload, wifi: null });
  });
});
