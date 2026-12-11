/// How many live translation sessions this computer should run at once.
///
/// ADVICE, NOT A LIMIT, for the languages the desk runs (Kyler's decision,
/// 2026-12-11): Settings says the number and warns past it, and never refuses.
/// It is a limit for one thing only: the languages phones may start on their
/// own, which nobody at the desk chose and which must not be able to overload
/// the laptop mid-service (see AppStore.onDemandLimit).
///
/// Each session is a capture of the input device, a 16 kHz AudioContext and
/// worklet feeding a WebSocket, and a 24 kHz playback graph — on the laptop
/// that is also metering, routing and serving the phones. Nothing here has
/// been measured against real hardware; the rule is a conservative guess:
///
///   by processor: half the logical cores the browser reports
///                 (navigator.hardwareConcurrency, 4 if it says nothing);
///   by memory:    one and a half sessions per GB the browser reports
///                 (navigator.deviceMemory — Chrome only, rounded and capped
///                 at 8, so it only ever lowers the answer on a small machine);
///   the smaller of the two, never under 1 and never over 8 — past eight
///   sessions a volunteer's machine is the wrong tool, and a second console is
///   the right one.
export const MAX_RECOMMENDED_SESSIONS = 8;

export interface MachineFacts {
  /// Logical cores, or null when the browser does not say.
  cores: number | null;
  /// Approximate RAM in GB, or null when the browser does not say.
  memoryGb: number | null;
}

export function recommendedSessions({ cores, memoryGb }: MachineFacts): number {
  const usableCores = cores !== null && Number.isFinite(cores) && cores > 0 ? cores : 4;
  const byCpu = Math.floor(usableCores / 2);
  const byMemory =
    memoryGb !== null && Number.isFinite(memoryGb) && memoryGb > 0
      ? Math.floor(memoryGb * 1.5)
      : Infinity;
  return Math.max(1, Math.min(byCpu, byMemory, MAX_RECOMMENDED_SESSIONS));
}

/// What this browser reports about the machine it runs on.
export function machineFacts(): MachineFacts {
  const nav = (typeof navigator === "undefined" ? {} : navigator) as {
    hardwareConcurrency?: number;
    deviceMemory?: number;
  };
  return {
    cores: typeof nav.hardwareConcurrency === "number" ? nav.hardwareConcurrency : null,
    memoryGb: typeof nav.deviceMemory === "number" ? nav.deviceMemory : null,
  };
}
