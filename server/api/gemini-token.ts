/// Included translation time: short-lived Gemini tokens minted from the
/// deployment's own key, for an organization without a key of its own (the
/// trial, an Event Pass, the Managed plan).
///
/// The balance lives in Supabase (`churches.translation_seconds`, see
/// supabase/migrations/20261108170000_translation_balance.sql) and is spent
/// UP FRONT, one session's slice at a time:
///
///   issue   — who is asking (their Supabase token, checked by PostgREST and
///             row-level security), grant the trial if this organization has
///             never had it, take up to SLICE seconds from the balance, mint a
///             one-use Gemini token whose message window is exactly that long,
///             and remember the grant under a random id.
///   release — the session ended: give back what was not used, measured on
///             THIS server's clock from when the token was issued. A client
///             that never releases simply pays for its whole slice; one that
///             lies about its usage cannot, because it is not asked.
///
/// Why up front: once a browser holds a token, the audio goes to Google and
/// never through here, so nothing on this side can count it afterwards. What
/// this side CAN do is bound it — Gemini stops accepting messages on a token
/// after its `expireTime`, and that is set to the seconds actually taken.
///
/// The token is honoured only on the BidiGenerateContentConstrained endpoint
/// (see web/src/lib/geminiLive.ts); its model is locked to ours.
///
/// Inlined helpers, no imports: every file under api/ builds as its own
/// function, and a shared module without a handler breaks the bundle.

/// Longest grant per session. Gemini's own connection lifetime is about ten
/// minutes and an audio session without compression fifteen, so a session
/// ends (goAway) before its slice does, and release returns the rest.
const SLICE_SECONDS = 15 * 60;
/// The trial, once per organization, granted on its first request.
const TRIAL_SECONDS = 30 * 60;
/// New trials per day across the deployment. Accounts are free and instant,
/// so the per-organization "once" alone would let a scripted signup loop
/// translate on the owner's key indefinitely; this bounds that whatever the
/// number of accounts (at about $1.10 per trial-language, ~$55/day at worst).
const TRIALS_PER_DAY = 50;
/// A session needs a moment to open with the token (newSessionExpireTime).
const OPEN_WINDOW_SECONDS = 60;
const OUTSIDE_TIMEOUT_MS = 5000;
const GEMINI_LIVE_MODEL = "models/gemini-3.5-live-translate-preview";
const ID_PATTERN = /^[0-9a-f]{32}$/;

function bad(error: string, status = 400): Response {
  return Response.json({ error }, { status });
}

function supabase(): { url: string; anon: string; service: string } | null {
  const url = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
  const anon = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && anon && service ? { url, anon, service } : null;
}

async function redis(command: unknown[]): Promise<unknown> {
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error("not_configured");
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("store_error");
  const body = (await response.json()) as { result?: unknown; error?: unknown };
  if (body.error) throw new Error("store_error");
  return body.result;
}

/// The caller's organization, read with THEIR token: PostgREST rejects a bad
/// token, and row-level security returns only their own memberships.
async function organizationOf(
  sb: { url: string; anon: string },
  token: unknown,
): Promise<{ id: string; trialGranted: boolean } | null> {
  if (typeof token !== "string" || token.length < 20 || token.length > 4096) return null;
  const res = await fetch(
    `${sb.url}/rest/v1/memberships?select=church_id,churches(trial_granted)&limit=1`,
    {
      headers: { apikey: sb.anon, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
    },
  );
  if (!res.ok) return null;
  const rows = (await res.json()) as { church_id?: unknown; churches?: { trial_granted?: unknown } | null }[];
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row || typeof row.church_id !== "string") return null;
  return { id: row.church_id, trialGranted: row.churches?.trial_granted === true };
}

/// A balance function, as the service role (the only role allowed to call it).
async function rpc(sb: { url: string; service: string }, fn: string, args: object): Promise<unknown> {
  const res = await fetch(`${sb.url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: {
      apikey: sb.service,
      Authorization: `Bearer ${sb.service}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`rpc_${fn}`);
  return res.json();
}

async function mintGeminiToken(key: string, seconds: number): Promise<string | null> {
  const now = Date.now();
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({
      uses: 1,
      expireTime: new Date(now + seconds * 1000).toISOString(),
      newSessionExpireTime: new Date(now + OPEN_WINDOW_SECONDS * 1000).toISOString(),
      liveConnectConstraints: { model: GEMINI_LIVE_MODEL },
    }),
    signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { name?: unknown };
  return typeof body.name === "string" ? body.name : null;
}

function newId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const grantKey = (id: string) => `gt:${id}`;

export async function POST(request: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return bad("bad_request");
  }
  const sb = supabase();
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!sb || !geminiKey) return bad("not_configured", 501);

  try {
    if (body["action"] === "release") {
      const id = body["id"];
      if (typeof id !== "string" || !ID_PATTERN.test(id)) return bad("bad_id");
      // GETDEL: a grant is returned at most once, however often it is released.
      const raw = await redis(["GETDEL", grantKey(id)]);
      if (typeof raw !== "string") return Response.json({ returned: 0 });
      const grant = JSON.parse(raw) as { church: string; seconds: number; at: number };
      const used = Math.ceil((Date.now() - grant.at) / 1000);
      const unused = Math.max(0, grant.seconds - used);
      if (unused > 0) await rpc(sb, "credit_translation", { church: grant.church, seconds: unused });
      return Response.json({ returned: unused });
    }

    if (body["action"] !== "issue") return bad("bad_action");
    const org = await organizationOf(sb, body["auth"]);
    if (!org) return bad("not_signed_in", 401);

    if (!org.trialGranted) {
      const day = `gt:trials:${new Date().toISOString().slice(0, 10)}`;
      const trials = await redis(["INCR", day]);
      if (trials === 1) await redis(["EXPIRE", day, 86_400]);
      if (typeof trials === "number" && trials <= TRIALS_PER_DAY) {
        await rpc(sb, "grant_translation_trial", { church: org.id, seconds: TRIAL_SECONDS });
      }
    }

    const granted = Number(await rpc(sb, "debit_translation", { church: org.id, wanted: SLICE_SECONDS }));
    if (!Number.isFinite(granted) || granted <= 0) return bad("no_time", 402);

    const token = await mintGeminiToken(geminiKey, granted);
    if (!token) {
      await rpc(sb, "credit_translation", { church: org.id, seconds: granted });
      return bad("mint_failed", 502);
    }
    const id = newId();
    await redis([
      "SET",
      grantKey(id),
      JSON.stringify({ church: org.id, seconds: granted, at: Date.now() }),
      "EX",
      granted + 3600,
    ]);
    return Response.json({ token, id, seconds: granted });
  } catch {
    return bad("unavailable", 503);
  }
}
