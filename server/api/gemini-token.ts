/// Included translation time: short-lived Gemini tokens minted from the
/// deployment's own key, for an organization without a key of its own (the
/// trial, an Event Pass, the Managed plan).
///
/// The balance lives in Supabase (`churches.translation_seconds`, see
/// supabase/migrations/20261108170000_translation_balance.sql) and is spent UP
/// FRONT, one slice per session, and NEVER given back:
///
///   issue — who is asking (their Supabase token, checked by PostgREST and
///           row-level security), grant the trial if this organization has
///           never had it, take up to SLICE seconds from the balance, and mint
///           a one-use Gemini token whose message window is exactly that long.
///
/// Why no refunds: once a browser holds a token, the audio goes to Google and
/// never through here, and Google offers no way to revoke a token early. Any
/// "give back the unused part" therefore trusts the client to stop using a
/// token that still works — a modified console could release at once, be
/// refunded, and keep talking (found in review, 2026-11-08). So the slice is
/// sized to Gemini's own connection lifetime (about ten minutes, after which it
/// sends goAway and the console reconnects for the next slice): continuous use
/// is charged almost exactly, and a session ended early costs the rest of its
/// slice at most. The one refund left is for OUR failure — a slice taken and
/// then no token delivered — and that is decided here, never by the client.
///
/// The token is honoured only on the BidiGenerateContentConstrained endpoint
/// (see web/src/lib/geminiLive.ts). Its model is locked to an allowlisted Live
/// translate id: the one the console asked for, or this deployment's default
/// when the request omits it or names anything else. The constraint never
/// receives an arbitrary string.
///
/// Inlined helpers, no local imports: every file under api/ builds as its own
/// unbundled ESM function. A shared module inside api/ without a handler
/// breaks the build, and an import from outside api/ (as tried with
/// `../web/src/lib/geminiModels` on 2026-12-09) is not resolvable at run time:
/// every request failed with ERR_MODULE_NOT_FOUND. So the allowlist is copied
/// here; gemini-token.test.ts fails if it drifts from web/src/lib/geminiModels.ts.

/// Keep in step with GEMINI_LIVE_MODELS in web/src/lib/geminiModels.ts.
export const GEMINI_LIVE_MODEL_IDS = [
  "models/gemini-3.5-live-translate-preview",
  "models/gemini-4-live-translate",
] as const;
type GeminiLiveModelId = (typeof GEMINI_LIVE_MODEL_IDS)[number];
export const GEMINI_LIVE_MODEL_DEFAULT: GeminiLiveModelId = "models/gemini-4-live-translate";
const ALLOWED_MODELS = new Set<string>(GEMINI_LIVE_MODEL_IDS);

/// The allowlisted resource name for `raw` (resource name or bare id), or null.
function allowlistedGeminiLiveModel(raw: string | null | undefined): GeminiLiveModelId | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const id = trimmed.startsWith("models/") ? trimmed : `models/${trimmed}`;
  return ALLOWED_MODELS.has(id) ? (id as GeminiLiveModelId) : null;
}

/// One session's slice: Gemini's own connection lifetime, so a continuously
/// running feed reconnects (goAway) about when its slice runs out anyway.
const SLICE_SECONDS = 10 * 60;
/// The trial, once per organization, granted on its first request.
const TRIAL_SECONDS = 30 * 60;
/// New trials per day across the deployment. Accounts are free and instant,
/// so the per-organization "once" alone would let a scripted signup loop
/// translate on the owner's key indefinitely; this bounds that whatever the
/// number of accounts (at about $1.10 per trial-language, ~$55/day at worst).
/// Counted only when a trial is actually granted (a place is taken first and
/// handed back otherwise), so requests that are refused or repeated cannot use
/// the day's trials up, and concurrent ones cannot exceed it.
/// The TRIALS_PER_DAY env var overrides this cap. Only a positive integer counts.
const TRIALS_PER_DAY = 50;
/// A session needs a moment to open with the token (newSessionExpireTime).
const OPEN_WINDOW_SECONDS = 60;
const OUTSIDE_TIMEOUT_MS = 5000;
/// Requests one address may make a minute. A console asks once per feed per
/// ten-minute slice, plus retries; a building of consoles behind one address
/// is nowhere near this. It bounds what an unauthenticated caller can make
/// this function spend on Supabase round trips.
const RATE_LIMIT_MAX = 120;
/// GEMINI_TOKEN_RATE_LIMIT_MAX overrides the cap above, same rule as
/// TRIALS_PER_DAY: a positive integer, or this default.

/// `false` (any case, surrounding space ignored) turns trial grants off.
/// Unset, blank, and every other value leave them on.
function envIsFalse(name: string): boolean {
  return process.env[name]?.trim().toLowerCase() === "false";
}

/// Whether this deployment sells plans (DEPLOY.md, "Billing is off by
/// default"). Only `true` turns it on. One variable for both sides: the
/// console reads VITE_BILLING_ENABLED at build time and this reads it at run
/// time (Vercel gives both the same env), so they cannot disagree.
function billingEnabled(): boolean {
  return process.env.VITE_BILLING_ENABLED?.trim().toLowerCase() === "true";
}

/// A positive integer from the environment, or `fallback`.
function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/// The model a token is locked to. The console's choice when it is on the
/// allowlist; otherwise the deployment default (`GEMINI_LIVE_MODEL`, or Gemini 4
/// when that is unset or not on the list). A request that names something
/// else does not fail the mint — a congregation mid-service still gets a
/// token — and the foreign string is never forwarded to Google.
function modelForToken(requested: unknown): GeminiLiveModelId {
  const chosen = typeof requested === "string" ? allowlistedGeminiLiveModel(requested) : null;
  if (chosen) return chosen;
  return allowlistedGeminiLiveModel(process.env.GEMINI_LIVE_MODEL) ?? GEMINI_LIVE_MODEL_DEFAULT;
}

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

/// Fixed-window counter per address, as in api/signal.ts. Fails OPEN: a
/// counter that cannot be reached must not stop a service's translation.
async function rateLimitWait(request: Request): Promise<number | null> {
  const forwarded = request.headers.get("x-forwarded-for");
  const address = forwarded ? forwarded.split(",")[0]?.trim() : request.headers.get("x-real-ip");
  if (!address) return null;
  const now = Date.now();
  const window = Math.floor(now / 60_000);
  const key = `gt:rl:${address}:${window}`;
  try {
    const count = await redis(["INCR", key]);
    if (count === 1) await redis(["EXPIRE", key, 120]);
    const limit = envPositiveInt("GEMINI_TOKEN_RATE_LIMIT_MAX", RATE_LIMIT_MAX);
    if (typeof count !== "number" || count <= limit) return null;
    return Math.max(1, Math.ceil(((window + 1) * 60_000 - now) / 1000));
  } catch {
    return null;
  }
}

/// The caller's organization, read with THEIR token: PostgREST rejects a bad
/// token, and row-level security returns only their own memberships.
async function organizationOf(
  sb: { url: string; anon: string },
  token: unknown,
): Promise<{ id: string; trialGranted: boolean; seconds: number } | null> {
  if (typeof token !== "string" || token.length < 20 || token.length > 4096) return null;
  const res = await fetch(
    `${sb.url}/rest/v1/memberships?select=church_id,churches(trial_granted,translation_seconds)&order=created_at.asc&limit=1`,
    {
      headers: { apikey: sb.anon, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
    },
  );
  // 401: the token itself is bad or expired. Anything else is this
  // deployment (no migration yet, Supabase down) — not the caller's fault.
  if (res.status === 401) return null;
  if (!res.ok) throw new Error("not_set_up");
  const rows = (await res.json()) as {
    church_id?: unknown;
    churches?: { trial_granted?: unknown; translation_seconds?: unknown } | null;
  }[];
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row || typeof row.church_id !== "string") return null;
  const seconds = row.churches?.translation_seconds;
  return {
    id: row.church_id,
    trialGranted: row.churches?.trial_granted === true,
    seconds: typeof seconds === "number" ? seconds : 0,
  };
}

/// A balance function, as the service role (the only role allowed to call it).
async function rpc(sb: { url: string; service: string }, fn: string, args: object): Promise<unknown> {
  const res = await fetch(`${sb.url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    // A new-style secret key (sb_secret_…) is not a JWT and goes in `apikey`
    // alone; Supabase rejects it as a Bearer token. A legacy service_role JWT
    // (eyJ…) needs both. Either way the request runs as the service role.
    headers: {
      apikey: sb.service,
      ...(sb.service.startsWith("eyJ") ? { Authorization: `Bearer ${sb.service}` } : {}),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`rpc_${fn}`);
  return res.json();
}

async function mintGeminiToken(key: string, seconds: number, model: GeminiLiveModelId): Promise<string | null> {
  const now = Date.now();
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({
      uses: 1,
      expireTime: new Date(now + seconds * 1000).toISOString(),
      newSessionExpireTime: new Date(now + OPEN_WINDOW_SECONDS * 1000).toISOString(),
      liveConnectConstraints: { model },
    }),
    signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { name?: unknown };
  return typeof body.name === "string" ? body.name : null;
}

export async function POST(request: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return bad("bad_request");
  }
  const sb = supabase();
  const geminiKey = process.env.GEMINI_API_KEY;
  const storeConfigured =
    (process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL) &&
    (process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN);
  // Anything missing is a fact about this deployment: 501, which the console
  // says once instead of retrying through an event.
  if (!sb || !geminiKey || !storeConfigured) return bad("not_configured", 501);

  try {
    if (body["action"] !== "issue") return bad("bad_action");
    const wait = await rateLimitWait(request);
    if (wait !== null) {
      return Response.json({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": String(wait) } });
    }
    const org = await organizationOf(sb, body["auth"]);
    if (!org) return bad("not_signed_in", 401);
    // Read on the caller's own token, so it is what they could see anyway.
    let balance = org.seconds;

    if (!org.trialGranted) {
      if (envIsFalse("TRIALS_ENABLED") || !billingEnabled()) {
        // Paid time already on the organization still mints below. A first
        // trial does not: this stops new grants on the deployment's key.
        // Billing off (the default) means no trials at all: time granted by
        // hand still works, nobody gets 30 minutes on the owner's key.
        if (!(org.seconds > 0)) return bad("trials_disabled", 503);
      } else {
      // The day's place is TAKEN before the grant and handed back if no trial
      // was given. Reading the count and adding to it afterwards let any
      // number of simultaneous first requests all see room under the cap and
      // all be granted (found in review, 2026-11-11).
      const day = `gt:trials:${new Date().toISOString().slice(0, 10)}`;
      const place = Number(await redis(["INCR", day]));
      if (place === 1) await redis(["EXPIRE", day, 86_400]);
      const trialsPerDay = envPositiveInt("TRIALS_PER_DAY", TRIALS_PER_DAY);
      let grantedTrial = false;
      if (place <= trialsPerDay) {
        try {
          grantedTrial =
            (await rpc(sb, "grant_translation_trial", { church: org.id, seconds: TRIAL_SECONDS })) === true;
        } catch (e) {
          await redis(["DECR", day]).catch(() => {});
          throw e;
        }
      }
      if (grantedTrial) {
        balance += TRIAL_SECONDS;
      } else {
        await redis(["DECR", day]).catch(() => {});
        // Nothing to spend yet, and nothing granted today: say so, so the
        // console can tell a new organization to come back tomorrow rather
        // than that it has used up time it never had.
        if (place > trialsPerDay && !(org.seconds > 0)) return bad("trials_full", 402);
      }
      }
    }

    const granted = Number(await rpc(sb, "debit_translation", { church: org.id, wanted: SLICE_SECONDS }));
    if (!Number.isFinite(granted) || granted <= 0) return bad("no_time", 402);

    // From here a slice is taken. If no token reaches the console, that is our
    // failure, and the slice goes back — the console's retry would otherwise
    // pay again for every attempt through an outage.
    let token: string | null = null;
    try {
      token = await mintGeminiToken(geminiKey, granted, modelForToken(body["model"]));
    } catch {
      token = null;
    }
    if (!token) {
      await rpc(sb, "credit_translation", { church: org.id, seconds: granted }).catch(() => {});
      return bad("mint_failed", 502);
    }
    // What is left after this slice, so the console can warn before it runs
    // out rather than at the moment it does.
    return Response.json({ token, seconds: granted, remaining: Math.max(0, balance - granted) });
  } catch (e) {
    if (e instanceof Error && e.message === "not_set_up") return bad("not_configured", 501);
    return bad("unavailable", 503);
  }
}
