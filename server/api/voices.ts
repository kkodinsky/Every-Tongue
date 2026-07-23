import { authorize } from "./_lib/auth";

// Lists the ElevenLabs voices on the account so the console can offer a voice
// picker for the cascade engine. Key stays server-side.
export async function GET(request: Request): Promise<Response> {
  if (!authorize(request)) return Response.json({ error: "unauthorized" }, { status: 401 });

  const elevenKey = process.env.ELEVENLABS_API_KEY;
  if (!elevenKey) return Response.json({ error: "server_misconfigured" }, { status: 500 });

  const res = await fetch("https://api.elevenlabs.io/v1/voices", { headers: { "xi-api-key": elevenKey } });
  if (!res.ok) return Response.json({ error: "upstream_error" }, { status: 502 });

  const body = (await res.json()) as { voices?: { voice_id: string; name: string }[] };
  const voices = (body.voices ?? []).map((v) => ({ id: v.voice_id, name: v.name }));
  return Response.json({ voices });
}
