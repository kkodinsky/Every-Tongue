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

/// The path the listener page is served from, always from the site root.
///
/// Root-absolute, and that is the whole point of this constant. The console is
/// built to `/console/index.html`, so resolving "listen.html" RELATIVELY —
/// which is what this did until 2026-08-19 — produced
/// `/console/listen.html`, a 404. It only ever worked from the bare `/console`
/// with no trailing slash, because that path has no directory to resolve
/// against; an operator who had bookmarked `/console/` was handing the
/// congregation a QR that led nowhere, and the console had no way to know.
///
/// `/listen` rather than `/listen.html`: it is rewritten to the same page (see
/// vercel.json), it is shorter to print on a sign and to say out loud, and a
/// shorter payload is a QR with fewer, larger modules — which is what gets
/// scanned off a projector at the back of a room.
export const LISTEN_PATH = "/listen";

/// Built from the page's own ORIGIN so it works on localhost, a preview
/// deployment, and production without configuration — the operator should never
/// have to know or type a hostname. The path is ours, not the page's: see
/// LISTEN_PATH for why taking it from the page was a bug.
export function joinUrl(base: string, room: string): string {
  const url = new URL(LISTEN_PATH, base);
  url.searchParams.set("room", room);
  return url.toString();
}

/// The address phones should be sent to, as `joinUrl`'s base.
///
/// Normally the page's own address. The exception is the self-hosted server
/// (selfhost/serve.ts): there the console runs at `http://localhost`, because
/// browsers give the microphone only to https or localhost, and "localhost" on
/// a phone is the phone. So that server adds a
/// `<meta name="every-tongue-join-origin">` naming the address phones can reach
/// (its public tunnel, or the laptop on the local network), and this prefers
/// it. Anything in it that is not a plain http(s) origin is ignored.
export function joinBase(doc: Document = document, fallback: string = location.href): string {
  const content = doc.querySelector('meta[name="every-tongue-join-origin"]')?.getAttribute("content") ?? "";
  try {
    const url = new URL(content);
    if ((url.protocol === "https:" || url.protocol === "http:") && url.pathname === "/" && !url.username) {
      return url.origin + "/";
    }
  } catch {
    // Not a URL: use the page's own address.
  }
  return fallback;
}

/// The host to print or say beside the QR ("open <host>/listen").
export function joinHost(doc: Document = document, fallback: string = location.href): string {
  return new URL(joinBase(doc, fallback)).host;
}

/// The base for the remote's pairing link. Pairing needs a secure page
/// (web/src/remote.ts), so only an https join address is used; otherwise the
/// console's own address, which is the one that can pair.
export function pairingBase(doc: Document = document, fallback: string = location.href): string {
  const base = joinBase(doc, fallback);
  return base.startsWith("https:") ? base : fallback;
}

/// A phone that has to be on the church wifi before the join URL resolves, and
/// a congregant who has to be told the password by someone. Both of those are
/// QR-shaped problems, and a camera app joins a network from `WIFI:` the same
/// way it opens a page from `https:`.
///
/// It cannot be ONE code. A QR carries a single payload and both formats are
/// terminal — there is no way to say "join this network, then open that page",
/// and no phone would chain them if there were. Two codes on one printed sheet
/// is the whole of what is possible here: wifi first, then the room.
///
/// The escape set is from the WPA3 spec's URI format, and it is not decoration:
/// a password containing `;` (or `:`, `,`, `"`, `\`) unescaped ends the field
/// early, and the QR joins nothing while looking perfectly valid. An empty
/// password means an open network, which is a different payload rather than an
/// empty field.
export function wifiPayload(ssid: string, password: string): string {
  const escape = (value: string) => value.replace(/([\\;,:"])/g, "\\$1");
  const network = `S:${escape(ssid)};`;
  return password === ""
    ? `WIFI:T:nopass;${network};`
    : `WIFI:T:WPA;${network}P:${escape(password)};;`;
}

/// Medium error correction: a projected or screen-photographed code is read at
/// an angle, partly glared, and sometimes out of focus. Low would be smaller but
/// gives up exactly the redundancy that matters in a dim room.
export function qrSvg(payload: string): string {
  return encodeQR(payload, "svg", { ecc: "medium" });
}

/// Parsed rather than assigned through innerHTML, matching the rule the rest of
/// the console follows: nothing in this app builds DOM from a markup string.
/// Returns null if the SVG could not be parsed, so a caller can fall back to
/// showing the code alone rather than rendering nothing at all.
export function qrElement(payload: string): SVGElement | null {
  const svg = qrSvg(payload);
  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
  if (parsed.querySelector("parsererror")) return null;
  const root = parsed.documentElement;
  return root instanceof SVGElement ? root : null;
}
