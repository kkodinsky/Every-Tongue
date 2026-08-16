/// Who is asking, and may they spend the deployment owner's money?
///
/// The three token routes mint credentials against provider accounts that
/// belong to whoever runs this deployment. Until now the gate was a shared
/// passphrase, which is the wrong shape for the job: it cannot be revoked for
/// one church without breaking every church, it spreads by being read aloud to
/// volunteers, and everyone holding it bills the same card.
///
/// The gate is now a church account plus an explicit entitlement — a column
/// only the service role can write (see the lock_entitlement_column migration;
/// row-level security has no opinion about columns, so the rename policy would
/// otherwise have let a church grant itself billing).
///
/// The token is verified by ASKING SUPABASE, not by checking a signature here.
/// One extra round trip per session mint — which happens once a service, plus
/// rotations — buys us never hand-rolling JWT verification, never tracking
/// which signing algorithm a project uses, and never being wrong about it in
/// a way that is silent.
///
/// Lives outside api/ deliberately: every file under api/ is built as its own
/// function, so a helper cannot live there. If Vercel's tracer ever fails to
/// bundle this, the fallback is to inline it in all three routes — but three
/// copies of a security check is the thing worth avoiding first.

export type Caller =
  /// A signed-in church whose entitlement was checked on this request.
  | { kind: "church"; churchId: string; churchName: string }
  /// The iOS app's baked token, or the console passphrase. Both are on their
  /// way out; the passphrase goes as soon as every console has signed in.
  | { kind: "legacy" };

export type AuthResult =
  | { ok: true; caller: Caller }
  | { ok: false; status: number; error: string };

/// Accepts either env name so the server can read the same values the browser
/// build already uses, without a second pair of variables to keep in step.
function supabaseEndpoint(): { url: string; key: string } | null {
  const url = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL;
  const key =
    process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  return url && key ? { url, key } : null;
}

function bearer(request: Request): string | null {
  const header = request.headers.get("authorization");
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
}

/// The pre-accounts credentials, accepted while consoles migrate. Empty env
/// values are ignored, so an unset variable can never authorize a blank
/// `Bearer ` — the same guard the inlined version carried.
function matchesLegacy(presented: string): boolean {
  const accepted = [process.env.APP_BEARER_TOKEN, process.env.CONSOLE_PASSWORD].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  return accepted.includes(presented);
}

/// May this request mint a credential against the built-in provider keys?
///
/// Order matters: legacy credentials are checked first and cheaply, so a
/// console that has not signed in yet costs no round trip and behaves exactly
/// as it did before accounts existed.
export async function authorizeBuiltinKeys(
  request: Request,
  fetchFn: typeof fetch = fetch,
): Promise<AuthResult> {
  const presented = bearer(request);
  if (presented === null) return { ok: false, status: 401, error: "unauthorized" };
  if (matchesLegacy(presented)) return { ok: true, caller: { kind: "legacy" } };

  const endpoint = supabaseEndpoint();
  // No accounts configured and the credential did not match a legacy one:
  // there is nothing else it could be.
  if (!endpoint) return { ok: false, status: 401, error: "unauthorized" };

  // One query answers both questions — is this token real, and does the church
  // behind it have the entitlement. It runs as the caller, so row-level
  // security returns their membership and nobody else's; an invalid or expired
  // token gets a 401 from Supabase rather than an empty list.
  let response: Response;
  try {
    response = await fetchFn(
      `${endpoint.url}/rest/v1/memberships?select=churches(id,name,uses_builtin_keys)&limit=1`,
      {
        headers: {
          apikey: endpoint.key,
          Authorization: `Bearer ${presented}`,
        },
      },
    );
  } catch {
    // Reaching Supabase failed. Not the caller's fault, and not a denial we
    // should dress up as one.
    return { ok: false, status: 503, error: "auth_unavailable" };
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  if (!response.ok) return { ok: false, status: 503, error: "auth_unavailable" };

  let rows: unknown;
  try {
    rows = await response.json();
  } catch {
    return { ok: false, status: 503, error: "auth_unavailable" };
  }

  const church = (Array.isArray(rows) ? rows[0] : null) as
    | { churches?: { id?: unknown; name?: unknown; uses_builtin_keys?: unknown } }
    | null
    | undefined;
  const id = church?.churches?.id;
  const name = church?.churches?.name;
  if (typeof id !== "string" || typeof name !== "string") {
    // A real account that belongs to no church. Distinct from a bad token, and
    // worth its own message: the fix is being added to a church, not signing in
    // again.
    return { ok: false, status: 403, error: "no_church" };
  }

  if (church?.churches?.uses_builtin_keys !== true) {
    // The ordinary case for every church but the deployment owner's, and not
    // an error in their setup — it is the product working as the landing page
    // describes it. The console turns this into "add your own API key".
    return { ok: false, status: 403, error: "bring_your_own_key" };
  }

  return { ok: true, caller: { kind: "church", churchId: id, churchName: name } };
}
