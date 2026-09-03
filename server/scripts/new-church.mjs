// Onboard a church: create its operator account, its church row, and the
// membership that ties them together.
//
// Creating a church is a decision about who gets access, so it happens here
// with the secret key rather than from the console — every client-facing policy
// on these tables is read-only for exactly that reason. This is the tool for
// church number two, and it is deliberately a script rather than a page: the
// person running it is whoever owns the deployment, and that will not be true
// of a self-serve signup until there is a story for who pays.
//
// The operator gets a password you choose here and tell them out of band; they
// change it with "Forgot your password?" on the sign-in door, which sends the
// reset over Resend (supabase/config.toml [auth.email.smtp]; DEPLOY.md,
// "Account email"). This script itself sends nothing: `email_confirm: true`
// below marks the address confirmed, so there is no confirmation round trip
// between a volunteer and a console they may be setting up an hour before a
// service.
//
//   SUPABASE_URL=https://<ref>.supabase.co \
//   SUPABASE_SECRET_KEY=sb_secret_... \
//   node scripts/new-church.mjs "Munich Church" operator@munich.example "their-password"
//
// The secret key is in the Supabase dashboard under Project Settings → API
// keys. It bypasses row-level security entirely — never put it in the console,
// a build, or this repo.

const [, , churchName, email, password] = process.argv;
const URL_BASE = process.env.SUPABASE_URL;
const SECRET = process.env.SUPABASE_SECRET_KEY;

if (!URL_BASE || !SECRET) throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY must be set");
if (!churchName || !email || !password) {
  throw new Error('usage: node scripts/new-church.mjs "<church name>" <operator email> <password>');
}
if (password.length < 12) {
  // Supabase's own minimum is lower; this one is ours. The account unlocks a
  // church's whole console, and it is typed once by someone who will paste it.
  throw new Error("choose a password of at least 12 characters");
}

/// One REST call against the project, with the secret key. Throws with the
/// server's own message: a half-created church is confusing enough without the
/// script hiding why it stopped.
async function api(path, { method = "POST", body, prefer } = {}) {
  const response = await fetch(`${URL_BASE}${path}`, {
    method,
    headers: {
      apikey: SECRET,
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
      ...(prefer ? { Prefer: prefer } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

// The user first: if the email is already taken, nothing else has been created
// yet and the script can be re-run against a corrected address.
const user = await api("/auth/v1/admin/users", {
  body: { email, password, email_confirm: true },
});
console.log(`operator ${email} created (${user.id})`);

const [church] = await api("/rest/v1/churches", {
  body: { name: churchName },
  prefer: "return=representation",
});
console.log(`church "${church.name}" created (${church.id})`);

await api("/rest/v1/memberships", {
  body: { user_id: user.id, church_id: church.id },
});
console.log(`membership linked`);

console.log(
  `\nDone. Tell them to open the console, go to Setup, and sign in as ${email}.` +
    `\nTheir first sign-in seeds the church's saved setup from whatever that laptop already has.`,
);
