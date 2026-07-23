// Lists the ElevenLabs voices on the account so the console can offer a voice
// picker for the cascade engine. Key stays server-side.
function authorize(request: Request): boolean {
  const accepted = [process.env.APP_BEARER_TOKEN, process.env.CONSOLE_PASSWORD].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  const auth = request.headers.get("authorization");
  const presented = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  return presented !== null && accepted.includes(presented);
}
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
