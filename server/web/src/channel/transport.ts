/// Exchanges a local SDP offer for OpenAI's answer over HTTPS, authorized by
/// the short-lived client secret (never the long-lived API key).
/// Port of OpenAIRealtimeTransport.swift. Translation sessions use the
/// dedicated translations calls endpoint (docs verified 2026-07-17); OpenAI's
/// WebRTC flow does not trickle ICE — the answer carries the server's
/// candidates.
export const TRANSLATIONS_CALLS_URL = "https://api.openai.com/v1/realtime/translations/calls";

export async function exchangeSDP(
  offer: string,
  clientSecret: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchFn(TRANSLATIONS_CALLS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${clientSecret}`,
      "Content-Type": "application/sdp",
    },
    body: offer,
  });

  const answer = await response.text();
  if (response.status < 200 || response.status >= 300 || answer === "") {
    throw new Error(`Realtime SDP exchange failed (${response.status})`);
  }
  return answer;
}
