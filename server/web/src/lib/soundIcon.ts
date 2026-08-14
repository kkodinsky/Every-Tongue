/// The speaker glyph on the listener page's one control.
///
/// The button's words already say what tapping it does, but they say it in a
/// language the reader may only half-know, and a congregant deciding whether
/// their phone is about to make a noise in a quiet room should not have to
/// read at all. The glyph carries the current state — waves for sound on, a
/// cross for sound off — so the control is legible at a glance in every
/// language the page speaks.
///
/// Built with createElementNS rather than an SVG string, matching the rule the
/// rest of the app follows: nothing here builds DOM out of markup.

const NS = "http://www.w3.org/2000/svg";

function path(d: string, filled: boolean): SVGPathElement {
  const node = document.createElementNS(NS, "path");
  node.setAttribute("d", d);
  node.setAttribute("fill", filled ? "currentColor" : "none");
  if (!filled) {
    node.setAttribute("stroke", "currentColor");
    node.setAttribute("stroke-width", "1.9");
    node.setAttribute("stroke-linecap", "round");
  }
  return node;
}

/// The speaker cone, shared by both states so the glyph reads as one object
/// changing rather than two different icons swapping.
const CONE = "M3.5 9.25h3.4L11.6 5.4a.7.7 0 0 1 1.15.53v12.14a.7.7 0 0 1-1.15.53L6.9 14.75H3.5a.9.9 0 0 1-.9-.9v-3.7a.9.9 0 0 1 .9-.9z";
/// Two arcs, near then far — sound leaving the speaker.
const WAVE_NEAR = "M15.9 9.4a3.9 3.9 0 0 1 0 5.2";
const WAVE_FAR = "M18.4 6.9a7.4 7.4 0 0 1 0 10.2";
/// A cross where the waves would be: silence drawn where sound was. Sized to
/// the arcs it replaces, so the two states weigh the same on the button.
const CROSS_A = "M16 9.1l5.6 5.8";
const CROSS_B = "M21.6 9.1l-5.6 5.8";

export function soundIcon(on: boolean): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "22");
  svg.setAttribute("height", "22");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.append(path(CONE, true));
  if (on) svg.append(path(WAVE_NEAR, false), path(WAVE_FAR, false));
  else svg.append(path(CROSS_A, false), path(CROSS_B, false));
  return svg;
}
