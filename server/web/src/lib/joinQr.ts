/// The join URL a listener's phone opens, and its QR code.
///
/// A six-character code read aloud across a room works, but it is the slowest
/// part of getting a congregation listening: it has to be heard correctly,
/// remembered, and typed. A QR turns that into pointing a camera.
///
/// By default the room code changes every time the operator goes live, so a
/// pre-made slide cannot carry it — hence the full-screen QR for projecting.
/// A church that sets a permanent code in Settings gets a URL that never
/// changes and can be printed once (bulletin, a sign by the door), which is
/// what this encodes; the listener page handles being scanned days before
/// anyone goes live.
import encodeQR from "@paulmillr/qr";

/// Built from the page's own location so it works on localhost, a preview
/// deployment, and production without configuration — the operator should never
/// have to know or type a hostname.
export function joinUrl(base: string, room: string): string {
  const url = new URL("listen.html", base);
  url.searchParams.set("room", room);
  return url.toString();
}

/// Medium error correction: a projected or screen-photographed code is read at
/// an angle, partly glared, and sometimes out of focus. Low would be smaller but
/// gives up exactly the redundancy that matters in a dim room.
export function joinQrSvg(url: string): string {
  return encodeQR(url, "svg", { ecc: "medium" });
}

/// Parsed rather than assigned through innerHTML, matching the rule the rest of
/// the console follows: nothing in this app builds DOM from a markup string.
/// Returns null if the SVG could not be parsed, so a caller can fall back to
/// showing the code alone rather than rendering nothing at all.
export function joinQrElement(url: string): SVGElement | null {
  const svg = joinQrSvg(url);
  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
  if (parsed.querySelector("parsererror")) return null;
  const root = parsed.documentElement;
  return root instanceof SVGElement ? root : null;
}
