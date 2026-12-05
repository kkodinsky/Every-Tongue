// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { joinBase, joinHost, joinUrl, pairingBase, qrSvg, wifiPayload } from "./joinQr";

describe("joinUrl", () => {
  it("points at the listener page, carrying the room code", () => {
    expect(joinUrl("https://example.com/index.html", "ABCDEF")).toBe(
      "https://example.com/listen?room=ABCDEF",
    );
  });

  // Derived from the page's own origin so the same build works on localhost, a
  // preview deployment, and production with no configuration.
  it("keeps the origin and port it was given", () => {
    expect(joinUrl("http://localhost:5173/", "ABCDEF")).toBe(
      "http://localhost:5173/listen?room=ABCDEF",
    );
  });

  // THE BUG THIS FILE EXISTS TO HOLD DOWN. The console is served from
  // /console/index.html, and a relative "listen.html" resolved against that
  // path is /console/listen.html — a 404. Every projected and printed QR led
  // there, and the console could not tell, because the code beside it was
  // correct and the page it pointed at simply did not exist.
  //
  // All three spellings of the console's own URL are asserted: Vercel serves
  // the console at each of them, so which one the operator has bookmarked
  // decided whether their congregation could join.
  it.each([
    "https://example.com/console",
    "https://example.com/console/",
    "https://example.com/console/index.html",
  ])("resolves from the site root, not the console's path (%s)", (base) => {
    expect(joinUrl(base, "ABCDEF")).toBe("https://example.com/listen?room=ABCDEF");
  });

  it("replaces an existing room parameter instead of appending a second", () => {
    const once = joinUrl("https://example.com/listen?room=OLDXXX", "ABCDEF");
    expect(once).toBe("https://example.com/listen?room=ABCDEF");
    expect(once.match(/room=/g)).toHaveLength(1);
  });
});

describe("joinQrSvg", () => {
  it("encodes the URL as a self-contained SVG", () => {
    const svg = qrSvg("https://example.com/listen.html?room=ABCDEF");
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("viewBox");
    // Modules as rects; no external references, so it renders with no network.
    expect(svg).toContain("<rect");
    expect(svg).not.toContain("http://www.w3.org/1999/xlink");
  });

  it("produces a square module grid", () => {
    const svg = qrSvg("https://example.com/listen.html?room=ABCDEF");
    const viewBox = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
    expect(viewBox).not.toBeNull();
    expect(viewBox![1]).toBe(viewBox![2]);
  });

  // A scanner needs the light margin; without it a code against a dark console
  // is unreliable. The encoder includes it, and this pins that assumption.
  it("leaves a quiet zone rather than starting modules at the edge", () => {
    const svg = qrSvg("https://example.com/listen.html?room=ABCDEF");
    expect(svg).not.toContain('<rect x="0" y="0"');
  });

  it("changes with the room code", () => {
    const a = qrSvg("https://example.com/listen.html?room=AAAAAA");
    const b = qrSvg("https://example.com/listen.html?room=BBBBBB");
    expect(a).not.toBe(b);
  });

  it("handles a production URL", () => {
    const svg = qrSvg("https://example.com/listen?room=ABCDEF");
    expect(svg.startsWith("<svg")).toBe(true);
  });

  // The reason LISTEN_PATH is /listen and not /listen.html: a shorter payload
  // is a QR with fewer, larger modules, and this one is read off a projector
  // from the back of a room. Pins the win so a future lengthening is a choice.
  it("encodes a smaller grid than the old .html path did", () => {
    const grid = (url: string) => Number(/viewBox="0 0 (\d+)/.exec(qrSvg(url))![1]);
    expect(grid("https://example.com/listen?room=ABCDEF")).toBeLessThanOrEqual(
      grid("https://example.com/listen.html?room=ABCDEF"),
    );
  });
});

describe("wifiPayload", () => {
  it("encodes a WPA network the way a camera app reads it", () => {
    expect(wifiPayload("Church Guest", "sunday123")).toBe(
      "WIFI:T:WPA;S:Church Guest;P:sunday123;;",
    );
  });

  it("escapes the characters that would otherwise end a field early", () => {
    // A password with a semicolon in it produces a QR that looks fine, scans
    // fine, and joins nothing — the failure this escape exists to prevent.
    expect(wifiPayload("Net;work", 'pa"ss;wo,rd:1\\2')).toBe(
      'WIFI:T:WPA;S:Net\\;work;P:pa\\"ss\\;wo\\,rd\\:1\\\\2;;',
    );
  });

  it("says open network rather than empty password", () => {
    // T:WPA with a blank P is a network nothing can join. A guest network with
    // no password is a real thing a church runs, and it has its own payload.
    expect(wifiPayload("Open Church", "")).toBe("WIFI:T:nopass;S:Open Church;;");
  });

  it("encodes to a QR like any other payload", () => {
    expect(qrSvg(wifiPayload("Church Guest", "sunday123"))).toContain("<svg");
  });
});

describe("joinBase (the self-hosted server's join address)", () => {
  const page = "http://localhost:8080/console";
  const docWith = (content: string | null) => {
    const doc = document.implementation.createHTMLDocument("console");
    if (content !== null) {
      const meta = doc.createElement("meta");
      meta.name = "every-tongue-join-origin";
      meta.content = content;
      doc.head.append(meta);
    }
    return doc;
  };

  it("uses the page's own address when the server adds nothing", () => {
    expect(joinBase(docWith(null), page)).toBe(page);
    expect(joinHost(docWith(null), page)).toBe("localhost:8080");
  });

  it("sends phones to the address the server names", () => {
    const doc = docWith("https://abc-def.trycloudflare.com");
    expect(joinUrl(joinBase(doc, page), "ABCDEF")).toBe("https://abc-def.trycloudflare.com/listen?room=ABCDEF");
    expect(joinHost(doc, page)).toBe("abc-def.trycloudflare.com");
    expect(joinUrl(joinBase(docWith("http://192.168.1.5:8080"), page), "ABCDEF")).toBe(
      "http://192.168.1.5:8080/listen?room=ABCDEF",
    );
  });

  it("ignores anything that is not a plain http(s) origin", () => {
    for (const bad of ["javascript:alert(1)", "not a url", "https://x.org/path", "https://u:p@x.org", "ftp://x.org"]) {
      expect(joinBase(docWith(bad), page), bad).toBe(page);
    }
  });

  it("pairs the remote only over https, else on the console's own address", () => {
    expect(pairingBase(docWith("https://abc-def.trycloudflare.com"), page)).toBe("https://abc-def.trycloudflare.com/");
    expect(pairingBase(docWith("http://192.168.1.5:8080"), page)).toBe(page);
  });
});
