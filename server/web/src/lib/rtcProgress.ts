/// How much REAL audio a WebRTC receiver has taken in, in seconds.
///
/// Shared by the background-audio spike and the listener page because the
/// subtlety here is easy to get wrong twice: `totalSamplesReceived` counts
/// packet-loss concealment, so a stalled stream keeps incrementing it while the
/// jitter buffer synthesises filler. Measuring with it alone makes a dead link
/// read as a perfect 100% — which is exactly how the first iPhone run
/// (2026-08-02) produced a false "survived". Concealment is subtracted.

export interface RtcProgress {
  /// Seconds of non-concealed audio received since the connection opened.
  seconds: number;
  /// True when the figure came from the media element's clock rather than
  /// receiver stats. A MediaStream-backed element advances its clock whether or
  /// not packets arrive, so a degraded reading cannot support a verdict.
  degraded: boolean;
}

const DEFAULT_CLOCK_RATE = 48000;

/// Pulled apart from the live RTCPeerConnection so it can be unit tested
/// against a plain array of stat reports.
export function progressFromStats(reports: Record<string, unknown>[]): number | null {
  const clockRates = new Map<string, number>();
  for (const r of reports) {
    if (r["type"] === "codec" && typeof r["clockRate"] === "number") {
      clockRates.set(String(r["id"]), r["clockRate"]);
    }
  }
  let samples: number | null = null;
  let concealed = 0;
  let clockRate = DEFAULT_CLOCK_RATE;
  for (const r of reports) {
    if (r["type"] !== "inbound-rtp" || r["kind"] !== "audio") continue;
    if (typeof r["totalSamplesReceived"] === "number") samples = r["totalSamplesReceived"];
    if (typeof r["concealedSamples"] === "number") concealed = r["concealedSamples"];
    const codecId = r["codecId"];
    if (typeof codecId === "string") clockRate = clockRates.get(codecId) ?? clockRate;
  }
  if (samples === null) return null;
  return Math.max(0, samples - concealed) / clockRate;
}

export async function rtcProgress(
  receiver: RTCPeerConnection,
  fallback: HTMLMediaElement,
): Promise<RtcProgress> {
  const reports: Record<string, unknown>[] = [];
  (await receiver.getStats()).forEach((report) => {
    reports.push(report as unknown as Record<string, unknown>);
  });
  const seconds = progressFromStats(reports);
  if (seconds !== null) return { seconds, degraded: false };
  return { seconds: fallback.currentTime, degraded: true };
}
