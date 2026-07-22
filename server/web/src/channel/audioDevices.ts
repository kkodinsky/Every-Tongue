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
/// the signal before it ever reaches the model.
export function captureConstraints(inputDeviceId: string | null): MediaStreamConstraints {
  return {
    audio: {
      ...(inputDeviceId ? { deviceId: { exact: inputDeviceId } } : {}),
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  };
}
