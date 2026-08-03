import { describe, expect, it } from "vitest";
import { joinQrSvg, joinUrl } from "./joinQr";

describe("joinUrl", () => {
  it("points at the listener page beside the console, carrying the room code", () => {
    expect(joinUrl("https://example.com/index.html", "ABCDEF")).toBe(
      "https://example.com/listen.html?room=ABCDEF",
    );
  });

  // Derived from the page's own location so the same build works on localhost, a
  // preview deployment, and production with no configuration.
  it("keeps the origin and port it was given", () => {
    expect(joinUrl("http://localhost:5173/", "ABCDEF")).toBe(
      "http://localhost:5173/listen.html?room=ABCDEF",
    );
  });

  it("resolves against a sub-path rather than the domain root", () => {
    expect(joinUrl("https://example.com/console/index.html", "ABCDEF")).toBe(
      "https://example.com/console/listen.html?room=ABCDEF",
    );
  });

  it("replaces an existing room parameter instead of appending a second", () => {
    const once = joinUrl("https://example.com/listen.html?room=OLDXXX", "ABCDEF");
    expect(once).toBe("https://example.com/listen.html?room=ABCDEF");
    expect(once.match(/room=/g)).toHaveLength(1);
  });
});

describe("joinQrSvg", () => {
  it("encodes the URL as a self-contained SVG", () => {
    const svg = joinQrSvg("https://example.com/listen.html?room=ABCDEF");
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("viewBox");
    // Modules as rects; no external references, so it renders with no network.
    expect(svg).toContain("<rect");
    expect(svg).not.toContain("http://www.w3.org/1999/xlink");
  });

  it("produces a square module grid", () => {
    const svg = joinQrSvg("https://example.com/listen.html?room=ABCDEF");
    const viewBox = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
    expect(viewBox).not.toBeNull();
    expect(viewBox![1]).toBe(viewBox![2]);
  });

  // A scanner needs the light margin; without it a code against a dark console
  // is unreliable. The encoder includes it, and this pins that assumption.
  it("leaves a quiet zone rather than starting modules at the edge", () => {
    const svg = joinQrSvg("https://example.com/listen.html?room=ABCDEF");
    expect(svg).not.toContain('<rect x="0" y="0"');
  });

  it("changes with the room code", () => {
    const a = joinQrSvg("https://example.com/listen.html?room=AAAAAA");
    const b = joinQrSvg("https://example.com/listen.html?room=BBBBBB");
    expect(a).not.toBe(b);
  });

  it("handles a long production URL", () => {
    const svg = joinQrSvg(
      "https://church-translate-token-nine.vercel.app/listen.html?room=ABCDEF",
    );
    expect(svg.startsWith("<svg")).toBe(true);
  });
});
