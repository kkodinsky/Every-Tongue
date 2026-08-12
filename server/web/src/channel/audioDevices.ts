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
  return {
    inputs: all.filter((d) => d.kind === "audioinput").map(info),
    outputs: all.filter((d) => d.kind === "audiooutput").map(info),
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
