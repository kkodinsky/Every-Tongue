/// Output channel selection for multi-channel interfaces (the church's Dante
/// rig). Per their tech guy: translation feeds are mono, and the picker must
/// offer stereo pairs AND the individual mono channels inside them — "1-2"
/// plus "1", "2"; then "3-4" plus "3", "4".
///
/// Encoding: "device" = whole device (browser default routing, the pre-existing
/// behavior); "m<n>" = single mono channel n; "s<n>" = stereo pair starting at
/// channel n. Channels are 0-based in code, 1-based in labels for the operator.
export type OutputMode = "device" | "mono" | "stereo";

export interface OutputSpec {
  mode: OutputMode;
  base: number;
}

export const WHOLE_DEVICE = "device";

export function outputChannelOptions(channelCount: number): { value: string; label: string }[] {
  const options = [{ value: WHOLE_DEVICE, label: "Whole device (default)" }];
  if (!Number.isFinite(channelCount) || channelCount < 1) return options;

  for (let base = 0; base < channelCount; base += 2) {
    const hasPair = base + 1 < channelCount;
    if (hasPair) {
      options.push({ value: `s${base}`, label: `Channels ${base + 1}-${base + 2} (stereo)` });
      options.push({ value: `m${base}`, label: `Channel ${base + 1} (mono)` });
      options.push({ value: `m${base + 1}`, label: `Channel ${base + 2} (mono)` });
    } else {
      // Trailing lone channel on an odd-count device.
      options.push({ value: `m${base}`, label: `Channel ${base + 1} (mono)` });
    }
  }
  return options;
}

export function parseOutputSpec(value: string): OutputSpec {
  const match = /^([ms])(\d+)$/.exec(value);
  if (!match) return { mode: "device", base: 0 };
  const base = Number(match[2]);
  if (!Number.isInteger(base) || base < 0) return { mode: "device", base: 0 };
  return { mode: match[1] === "m" ? "mono" : "stereo", base };
}

/// Compact label for a feed's output assignment, for the Live screen's feed
/// tiles. Lower case here; the tile's CSS does the uppercasing.
export function formatOutputSpec(value: string): string {
  return describeOutputSpec(parseOutputSpec(value));
}

/// Same label from an already-parsed spec, for callers that hold one.
export function describeOutputSpec(spec: OutputSpec): string {
  if (spec.mode === "device") return "whole device";
  if (spec.mode === "mono") return `ch ${spec.base + 1} mono`;
  return `ch ${spec.base + 1}-${spec.base + 2} st`;
}

/// Whether a session with these feeds plays through the OutputRouter, and the
/// output assignments it will carry.
///
/// One function because two copies of this rule drifted apart: Go Live routed
/// a slot-less feed through the router as soon as listener streaming was on,
/// while "Test audio output" still decided on slots alone. The beep therefore
/// went out the <audio> element and reached the Dante interface while the live
/// service, on the router, did not — a green test on a silent room, which is
/// worse than no test at all. Whatever answers this question must answer it
/// once, for both.
export function planOutputRouting(opts: {
  /// `output` of each ENABLED slot, in order.
  slotOutputs: string[];
  /// The church had switched phones on before they became always-on
  /// (settings.phonesWereSwitchedOn). Such a church has played a single
  /// whole-device feed through the router ever since, and keeps doing so.
  phonesWereSwitchedOn: boolean;
}): { usesRouter: boolean; specs: OutputSpec[] } {
  const { slotOutputs, phonesWereSwitchedOn } = opts;
  // A `multiFeed` flag used to gate all of this, because the OpenAI engine ran
  // one feed and tapped its remote WebRTC stream instead of ever reaching the
  // router. That engine was removed on 2026-08-20 and the flag went with it —
  // every feed is a router feed now, which is why the flag is not merely
  // defaulted to true: there is no longer a caller who could pass false.
  //
  // Phones no longer force the router (2026-12-11). They are always on now,
  // and forcing it would have moved every single whole-device church off the
  // path its room has always heard. A whole-device feed's own playback graph
  // carries a listener tap (GeminiChannel.listenerStream), the same one an
  // on-request feed uses, so phones hear it without the router. A church that
  // had phones switched on was already on the router, and stays there.
  const usesRouter =
    slotOutputs.length > 1 ||
    slotOutputs.some((o) => o !== WHOLE_DEVICE) ||
    phonesWereSwitchedOn;
  const specs =
    slotOutputs.length > 0
      ? slotOutputs.map(parseOutputSpec)
      : [parseOutputSpec(WHOLE_DEVICE)];
  return { usesRouter, specs };
}

/// `sinkId` (both the constructor option and the method) ships in Chrome but
/// isn't in the DOM typings yet.
export type SinkAwareContext = AudioContext & {
  sinkId?: string;
  setSinkId?(id: string): Promise<void>;
};

/// An AudioContext already pointed at the chosen device where the browser
/// supports it.
///
/// This matters for more than tidiness: `destination.maxChannelCount` describes
/// the device the context was CREATED for. A context created on the default
/// output and re-pointed afterwards can still report the DEFAULT device's
/// count — so on a Mac whose default output is the 2-channel built-in speakers,
/// a 16-channel Dante interface looked like 2 channels, and every per-channel
/// assignment above channel 2 was silently clamped onto channel 2.
///
/// An unknown id leaves the context permanently suspended, so callers must pass
/// an id that is currently enumerated (resolveDevice already nulls anything
/// stale). Browsers that don't know the option ignore it — callers fall back to
/// setSinkId.
export function createContextForDevice(deviceId: string | null): SinkAwareContext {
  if (!deviceId) return new AudioContext();
  return new AudioContext({ sinkId: deviceId } as AudioContextOptions) as SinkAwareContext;
}

/// How many output channels the chosen device exposes. Falls back to 2 when the
/// browser won't say (or the device can't be selected).
/// `onDiag` reports HOW the answer was reached, because the number alone is
/// not trustworthy and a wrong one is invisible: every failure here returns a
/// plausible 2, and a genuine stereo device returns 2 as well. An operator
/// looking at a picker that stops at "Channels 1-2" cannot tell whether the
/// interface really is stereo, whether the probe never reached it and read the
/// system default's count instead (see createContextForDevice), or whether it
/// threw and fell back. Those want different fixes, so the log says which.
export async function probeOutputChannelCount(
  deviceId: string | null,
  onDiag?: (message: string) => void,
): Promise<number> {
  let context: SinkAwareContext | null = null;
  try {
    context = createContextForDevice(deviceId);
    // Fallback for browsers that ignored the sinkId constructor option.
    let onChosenDevice = !deviceId || context.sinkId === deviceId;
    if (deviceId && !onChosenDevice && context.setSinkId) {
      await context.setSinkId(deviceId);
      onChosenDevice = true;
    }
    const max = context.destination.maxChannelCount;
    const count = Number.isFinite(max) && max >= 1 ? max : 2;
    onDiag?.(
      onChosenDevice
        ? `output channel probe: device reports ${count} channel(s)`
        : `output channel probe: could NOT point at the chosen device — ${count} may describe the system default, not the interface`,
    );
    return count;
  } catch (e) {
    onDiag?.(`output channel probe failed (${String(e)}) — assuming 2 channels`);
    return 2;
  } finally {
    void context?.close().catch(() => {});
  }
}

/// The stored string for a parsed spec — the inverse of parseOutputSpec, so
/// two spellings of the same output ("garbage" and "device") compare equal.
export function encodeOutputSpec(spec: OutputSpec): string {
  if (spec.mode === "device") return WHOLE_DEVICE;
  return `${spec.mode === "mono" ? "m" : "s"}${spec.base}`;
}

/// The test tone's "every output" choice, and its default.
export const ALL_OUTPUTS = "all";

/// One place the test tone can be sent: a distinct output, named by the feeds
/// that play to it.
export interface ToneTarget {
  value: string;
  label: string;
}

/// The outputs the enabled feeds play to, once each and in feed order. Two
/// feeds on one channel are one place to test, not two.
export function distinctOutputs(outputs: string[]): string[] {
  return [...new Set(outputs.map((o) => encodeOutputSpec(parseOutputSpec(o))))];
}

/// What the test-tone picker offers: every output, then each output on its
/// own, labelled by the languages on it so the operator picks a feed rather
/// than decoding a channel number. Empty when there is only one place the
/// tone could go — a picker with one option is no choice at all.
export function toneTargetOptions(feeds: { name: string; output: string }[]): ToneTarget[] {
  const byOutput = new Map<string, string[]>();
  for (const feed of feeds) {
    const value = encodeOutputSpec(parseOutputSpec(feed.output));
    byOutput.set(value, [...(byOutput.get(value) ?? []), feed.name]);
  }
  if (byOutput.size < 2) return [];
  return [
    { value: ALL_OUTPUTS, label: "All outputs" },
    ...[...byOutput].map(([value, names]) => ({
      value,
      label: `${names.join(" + ")} — ${formatOutputSpec(value)}`,
    })),
  ];
}

/// Which of `outputs` a test with this choice beeps on. A choice that no
/// longer matches any feed (its slot was disabled or moved since) falls back
/// to all of them: a beep on every output is a test that still means
/// something, where a beep on none would be a pass about nothing.
export function toneTargets(outputs: string[], choice: string): string[] {
  const all = distinctOutputs(outputs);
  return all.includes(choice) ? [choice] : all;
}
