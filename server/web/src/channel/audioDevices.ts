/// Audio device discovery + persistence resolution for the operator console.
/// Device labels are only available after mic permission is granted, so the
/// enumerate call primes permission with a throwaway stream first.
export interface AudioDeviceInfo {
  deviceId: string;
  label: string;
}

export interface AudioDeviceList {
  inputs: AudioDeviceInfo[];
  outputs: AudioDeviceInfo[];
  /// Alias id → the real device it currently stands for. See ALIAS_IDS.
  /// Split by direction because the SAME id ("communications") names both an
  /// input and an output: the church's Dante module is the Windows
  /// communications device for capture and playback at once, and one flat map
  /// lets whichever came last silently answer for both.
  aliases: { inputs: Record<string, string>; outputs: Record<string, string> };
}

/// Windows has TWO default-output ROLES — the ordinary one and a separate
/// "Communications" one — and Chromium enumerates each as an extra device
/// whose label carries the role as a prefix ("Suhtlus - Speakers (Dante USB
/// I/O Module)" on an Estonian machine). They are pointers, not hardware.
///
/// They are kept out of the pickers for two reasons. The operator sees the
/// interface listed twice with no way to tell which entry is the real one —
/// the church's sound team spent the 2026-08-13 conference switching between
/// them trying to find the working one. And what an alias points AT is a
/// Windows setting: choose one, have somebody change that setting, and the
/// console is silently addressing different hardware with the console showing
/// no change at all.
///
/// "System default" is still offered — as the null selection, which is the
/// honest way to say it — so nothing is lost by dropping these.
const ALIAS_IDS = new Set(["default", "communications"]);

export function isAliasDeviceId(deviceId: string): boolean {
  return ALIAS_IDS.has(deviceId);
}

/// Two of the same interface report the SAME label, so a picker would show two
/// identical lines addressing different hardware — the operator cannot even
/// tell whether their selection changed. Number the duplicates so at minimum
/// one can be tried and then the other.
///
/// Only duplicates are numbered: a lone device keeps its plain name. The
/// numbering follows enumeration order, which is stable while nothing is
/// replugged, and says nothing about which physical box is which — that is not
/// knowable from the browser. It exists to make them distinguishable, not
/// identifiable.
export function disambiguateLabels(devices: AudioDeviceInfo[]): AudioDeviceInfo[] {
  const totals = new Map<string, number>();
  for (const d of devices) totals.set(d.label, (totals.get(d.label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return devices.map((d) => {
    if ((totals.get(d.label) ?? 0) < 2) return d;
    const n = (seen.get(d.label) ?? 0) + 1;
    seen.set(d.label, n);
    return { ...d, label: `${d.label} — #${n}` };
  });
}

/// A saved device id checked against what's currently plugged in. `missing`
/// distinguishes "operator never chose" from "their USB interface is gone" —
/// the latter deserves a visible warning before a service.
export function resolveDevice(
  saved: string | null,
  available: AudioDeviceInfo[],
): { deviceId: string | null; missing: boolean } {
  if (saved === null) return { deviceId: null, missing: false };
  if (available.some((d) => d.deviceId === saved)) return { deviceId: saved, missing: false };
  return { deviceId: null, missing: true };
}

export async function primeAndEnumerate(): Promise<AudioDeviceList> {
  // Permission prime: labels come back empty until getUserMedia has been
  // granted once for this origin. The throwaway stream stops immediately.
  const prime = await navigator.mediaDevices.getUserMedia({ audio: true });
  prime.getTracks().forEach((track) => track.stop());

  const all = await navigator.mediaDevices.enumerateDevices();
  const info = (d: MediaDeviceInfo, index: number): AudioDeviceInfo => ({
    deviceId: d.deviceId,
    label: d.label || `Device ${index + 1}`,
  });
  const real = (kind: MediaDeviceKind) =>
    all.filter((d) => d.kind === kind && !isAliasDeviceId(d.deviceId));

  // An alias shares its groupId with the hardware it points at, which is how a
  // setting saved before the aliases were hidden is upgraded to the real
  // device instead of reading as unplugged.
  const aliasesFor = (kind: MediaDeviceKind): Record<string, string> => {
    const map: Record<string, string> = {};
    for (const alias of all.filter((d) => d.kind === kind && isAliasDeviceId(d.deviceId))) {
      const target = real(kind).find((d) => d.groupId === alias.groupId);
      if (target) map[alias.deviceId] = target.deviceId;
    }
    return map;
  };

  return {
    inputs: disambiguateLabels(real("audioinput").map(info)),
    outputs: disambiguateLabels(real("audiooutput").map(info)),
    aliases: { inputs: aliasesFor("audioinput"), outputs: aliasesFor("audiooutput") },
  };
}

/// Line-level board feed, not a mic: Chrome's voice processing (echo
/// cancellation, noise suppression, AGC) must all be off or it will chew up
/// the signal before it ever reaches the model. When a specific input channel
/// is going to be extracted, ask the device for all its channels so the
/// splitter has them to choose from.
///
/// The one exception is echo cancellation on a bare computer mic (see
/// captureConstraintsFor): a laptop that is also speaking the translation
/// hears itself, and the engine then translates its own translation in a
/// loop. cancelEcho defaults off so every raw path stays raw.
export function captureConstraints(
  inputDeviceId: string | null,
  channelCount?: number,
  cancelEcho = false,
): MediaStreamConstraints {
  return {
    audio: {
      ...(inputDeviceId ? { deviceId: { exact: inputDeviceId } } : {}),
      ...(channelCount && channelCount > 1 ? { channelCount: { ideal: channelCount } } : {}),
      echoCancellation: cancelEcho,
      noiseSuppression: false,
      autoGainControl: false,
    },
  };
}

/// True when a device label reads as a computer's own microphone rather
/// than an interface/board feed. Labels are the only signal the browser
/// gives us; the patterns cover macOS ("MacBook Pro Microphone", "Built-in
/// Microphone", Chrome's "Default - …" prefix) and Windows laptops
/// ("Microphone Array (Realtek…)"). Unknown labels count as NOT built-in —
/// degrading a real service's board feed is worse than a loop in a demo.
export function isBareComputerMic(label: string): boolean {
  return /built-?in|internal|microphone array|(macbook|imac|mac mini|mac studio).*(microphone|mic)/i.test(
    label,
  );
}

/// captureConstraints with the echo-cancellation decision made from the
/// chosen device's own label: a bare computer mic (someone demoing on one
/// machine) gets echo cancellation so the engine never hears its own
/// translation; every interface/board feed keeps the untouched path. Falls
/// back to raw whenever the device list or label is unavailable.
export async function captureConstraintsFor(
  inputDeviceId: string | null,
  channelCount?: number,
): Promise<MediaStreamConstraints> {
  let cancelEcho = false;
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const inputs = all.filter((d) => d.kind === "audioinput");
    const chosen = inputDeviceId
      ? inputs.find((d) => d.deviceId === inputDeviceId)
      : (inputs.find((d) => d.deviceId === "default") ?? inputs[0]);
    cancelEcho = !!chosen?.label && isBareComputerMic(chosen.label);
  } catch {
    /* no device list — stay raw */
  }
  return captureConstraints(inputDeviceId, channelCount, cancelEcho);
}

/// Options for the input-channel picker. Channel 0 in the code is "Channel 1"
/// to the operator. `null`/"" means "use the device as-is" (its default
/// down-mix), which is the right default for a plain mono aux send.
export function channelOptions(channelCount: number): { value: string; label: string }[] {
  const options = [{ value: "", label: "All channels (default)" }];
  for (let i = 0; i < channelCount; i++) {
    options.push({ value: String(i), label: `Channel ${i + 1}` });
  }
  return options;
}

/// How many input channels the chosen device exposes. Probed by opening it
/// briefly and reading the track capabilities/settings; falls back to 1 (the
/// safe assumption) when the browser won't say. The probe stream is released
/// immediately.
export async function probeChannelCount(inputDeviceId: string | null): Promise<number> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia(
      captureConstraints(inputDeviceId, 32),
    );
    const track = stream.getAudioTracks()[0];
    const fromCapabilities = track?.getCapabilities?.().channelCount?.max;
    const fromSettings = track?.getSettings().channelCount;
    stream.getTracks().forEach((t) => t.stop());
    return Math.max(1, fromCapabilities ?? fromSettings ?? 1);
  } catch {
    return 1;
  }
}
