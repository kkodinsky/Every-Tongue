// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  generateNonce,
  generateRemoteKey,
  isValidRemoteKey,
  pairingUrl,
  parsePairing,
  proofFor,
  REMOTE_PATH,
  sameProof,
} from "./remoteAuth";

const KEY = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";

describe("keys and nonces", () => {
  it("mints a key of the shape both sides check for", () => {
    const key = generateRemoteKey();
    expect(isValidRemoteKey(key)).toBe(true);
    // Fed through the validator that guards what comes back out of storage, so
    // a change to either cannot pass unnoticed.
    expect(key).toHaveLength(32);
  });

  it("refuses a key somebody edited by hand", () => {
    expect(isValidRemoteKey("")).toBe(false);
    expect(isValidRemoteKey("nope")).toBe(false);
    expect(isValidRemoteKey(KEY.toUpperCase())).toBe(false);
    expect(isValidRemoteKey(KEY + "00")).toBe(false);
  });

  it("does not repeat itself", () => {
    const keys = new Set(Array.from({ length: 50 }, () => generateRemoteKey()));
    const nonces = new Set(Array.from({ length: 50 }, () => generateNonce()));
    expect(keys.size).toBe(50);
    expect(nonces.size).toBe(50);
  });
});

describe("proofFor", () => {
  it("is deterministic for the same key and nonces", async () => {
    const a = await proofFor(KEY, "remote", "n1", "n2");
    const b = await proofFor(KEY, "remote", "n1", "n2");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("labels the two directions apart", async () => {
    // Without the label, one HMAC over the two nonces would authenticate in
    // both directions and a man in the middle could pass each side's proof to
    // the other.
    const remote = await proofFor(KEY, "remote", "n1", "n2");
    const console_ = await proofFor(KEY, "console", "n1", "n2");
    expect(remote).not.toBe(console_);
  });

  it("binds to both nonces, in order", async () => {
    const base = await proofFor(KEY, "remote", "n1", "n2");
    expect(await proofFor(KEY, "remote", "n1", "other")).not.toBe(base);
    expect(await proofFor(KEY, "remote", "other", "n2")).not.toBe(base);
    // Swapped: neither side may choose the whole signed string, or a proof
    // seen once could be replayed.
    expect(await proofFor(KEY, "remote", "n2", "n1")).not.toBe(base);
  });

  it("does not verify under a different key", async () => {
    const mine = await proofFor(KEY, "remote", "n1", "n2");
    const theirs = await proofFor(OTHER, "remote", "n1", "n2");
    expect(sameProof(mine, theirs)).toBe(false);
  });
});

describe("sameProof", () => {
  it("compares equal proofs as equal", () => {
    expect(sameProof("abc", "abc")).toBe(true);
  });

  it("refuses different lengths and different content", () => {
    expect(sameProof("abc", "abcd")).toBe(false);
    expect(sameProof("abc", "abd")).toBe(false);
    expect(sameProof("", "")).toBe(true);
  });
});

describe("pairing links", () => {
  it("puts the pairing in the fragment, never the query", () => {
    // A key that can end a service must not reach the server, a proxy log or
    // the deployment's access log.
    const url = pairingUrl("https://every-tongue.com/console/", { room: "ABC345", key: KEY });
    expect(url).toBe(`https://every-tongue.com${REMOTE_PATH}#r=ABC345&k=${KEY}`);
    expect(new URL(url).search).toBe("");
  });

  it("resolves the remote path from the origin, not the console's path", () => {
    // The bug this rules out is the QR one: resolving relatively from
    // /console/ produced /console/remote, a 404 — and this is the URL somebody
    // scans off a screen while a service is starting.
    expect(pairingUrl("https://example.org/console/index.html", { room: "ABC345", key: KEY })).toBe(
      `https://example.org/remote#r=ABC345&k=${KEY}`,
    );
  });

  it("round-trips through the fragment", () => {
    const url = new URL(pairingUrl("https://example.org/", { room: "ABC345", key: KEY }));
    expect(parsePairing(url.hash)).toEqual({ room: "ABC345", key: KEY });
  });

  it("accepts a fragment with or without its leading hash", () => {
    expect(parsePairing(`r=ABC345&k=${KEY}`)).toEqual({ room: "ABC345", key: KEY });
  });

  it("normalizes the room the way every other code in this app is normalized", () => {
    expect(parsePairing(`r=abc345&k=${KEY}`)).toEqual({ room: "ABC345", key: KEY });
  });

  it("refuses a room code that could not exist", () => {
    // The alphabet drops the characters that get misread (I O S Z U V, and the
    // digits 1 and 2); a link carrying one is a mistyped link, not a room.
    expect(parsePairing(`r=ABCIOS&k=${KEY}`)).toBeNull();
    expect(parsePairing(`r=ABC123&k=${KEY}`)).toBeNull();
    expect(parsePairing(`r=SHORT&k=${KEY}`)).toBeNull();
  });

  it("refuses a malformed or missing key", () => {
    expect(parsePairing("r=ABC345")).toBeNull();
    expect(parsePairing("r=ABC345&k=nope")).toBeNull();
    expect(parsePairing("")).toBeNull();
    expect(parsePairing("#")).toBeNull();
  });
});
