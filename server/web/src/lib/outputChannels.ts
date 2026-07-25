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

/// How many output channels the chosen device exposes. Read from the
/// AudioContext destination after pointing it at the device; falls back to 2
/// when the browser won't say (or setSinkId isn't supported).
export async function probeOutputChannelCount(deviceId: string | null): Promise<number> {
  let context: AudioContext | null = null;
  try {
    context = new AudioContext();
    if (deviceId && "setSinkId" in context) {
      await (context as AudioContext & { setSinkId(id: string): Promise<void> }).setSinkId(deviceId);
    }
    const max = context.destination.maxChannelCount;
    return Number.isFinite(max) && max >= 1 ? max : 2;
  } catch {
    return 2;
  } finally {
    void context?.close().catch(() => {});
  }
}
