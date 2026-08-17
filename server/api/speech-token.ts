import { authorizeBuiltinKeys } from "../lib/churchAuth";

// Mints a short-lived Azure Speech authorization token from the server-side
// key, so the browser SDK can talk to Azure without ever holding the key
// (same pattern as the OpenAI client-secret). Token is valid ~10 min; the
// browser re-fetches when starting a session.

export async function POST(request: Request): Promise<Response> {
  const auth = await authorizeBuiltinKeys(request);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  const key = process.env.AZURE_SPEECH_KEY;
  const region = process.env.AZURE_SPEECH_REGION;
  if (!key || !region) return Response.json({ error: "server_misconfigured" }, { status: 500 });

  const res = await fetch(`https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`, {
    method: "POST",
    headers: { "Ocp-Apim-Subscription-Key": key, "Content-Length": "0" },
  });
  if (!res.ok) return Response.json({ error: "token_failed", status: res.status }, { status: 502 });

  const token = await res.text();
  return Response.json({ token, region });
}
