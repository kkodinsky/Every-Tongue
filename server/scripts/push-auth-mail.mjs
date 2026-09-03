#!/usr/bin/env node
/// Push the account-email templates, their subjects, and the password minimum
/// to the hosted Supabase project — and nothing else.
///
/// `supabase config push` would do this too, but it overwrites the project's
/// ENTIRE auth configuration from config.toml, and DEPLOY.md records how that
/// once reset site_url to 127.0.0.1. Until the whole [auth] block has been
/// audited against the dashboard, this pushes only the fields the repo is the
/// source of truth for. On 2026-09-03 the hosted project still had Supabase's
/// stock recovery email and a 6-character minimum, so the templates in
/// supabase/templates/ had never actually been applied.
///
///   SUPABASE_ACCESS_TOKEN=sbp_… node scripts/push-auth-mail.mjs          # show the diff
///   SUPABASE_ACCESS_TOKEN=sbp_… node scripts/push-auth-mail.mjs --apply  # push it
///
/// The token is a personal access token (supabase.com → Account → Access
/// Tokens), the same kind the CLI logs in with. The project ref is read from
/// supabase/.temp/project-ref, which `supabase link` writes.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path) => readFileSync(resolve(root, path), "utf8");

const token = process.env.SUPABASE_ACCESS_TOKEN;
if (!token) {
  console.error("Set SUPABASE_ACCESS_TOKEN (supabase.com → Account → Access Tokens).");
  process.exit(2);
}
const ref = read("supabase/.temp/project-ref").trim();
if (!/^[a-z]{20}$/.test(ref)) {
  console.error(`supabase/.temp/project-ref does not look like a project ref: ${ref}`);
  process.exit(2);
}

// Subjects and the password minimum come from config.toml so there is exactly
// one place to change them; the markup comes from the template files.
const toml = read("supabase/config.toml");
const subject = (kind) => {
  const match = toml.match(
    new RegExp(`\\[auth\\.email\\.template\\.${kind}\\]\\s*\\nsubject = "([^"]+)"`),
  );
  if (!match) throw new Error(`no subject for ${kind} in config.toml`);
  return match[1];
};
const minLength = Number(toml.match(/^minimum_password_length = (\d+)/m)?.[1]);
if (!Number.isInteger(minLength)) throw new Error("no minimum_password_length in config.toml");

const kinds = ["recovery", "confirmation", "invite", "email_change"];
const desired = { password_min_length: minLength };
for (const kind of kinds) {
  desired[`mailer_templates_${kind}_content`] = read(`supabase/templates/${kind}.html`);
  desired[`mailer_subjects_${kind}`] = subject(kind);
}

const api = `https://api.supabase.com/v1/projects/${ref}/config/auth`;
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

const current = await fetch(api, { headers }).then(async (r) => {
  if (!r.ok) throw new Error(`GET ${r.status}: ${await r.text()}`);
  return r.json();
});

const changes = Object.entries(desired).filter(([key, value]) => (current[key] ?? null) !== value);
if (changes.length === 0) {
  console.log(`${ref}: hosted auth mail already matches the repo.`);
  process.exit(0);
}
const show = (v) => (typeof v === "string" && v.length > 60 ? `${v.length} chars` : JSON.stringify(v));
for (const [key, value] of changes) {
  console.log(`${key}: ${show(current[key] ?? null)} → ${show(value)}`);
}
if (current.smtp_host == null) {
  console.log(
    "\nNOTE: the hosted project has no custom SMTP host. Mail goes out from Supabase's own\n" +
      "sender, which is rate-limited and looks like phishing (supabase/templates/_README.md).\n" +
      "Set Resend up in the dashboard: Authentication → Emails → SMTP (DEPLOY.md, Account email).",
  );
}

if (!process.argv.includes("--apply")) {
  console.log("\nDry run. Re-run with --apply to push these.");
  process.exit(0);
}
const response = await fetch(api, {
  method: "PATCH",
  headers,
  body: JSON.stringify(Object.fromEntries(changes)),
});
if (!response.ok) throw new Error(`PATCH ${response.status}: ${await response.text()}`);
console.log(`\nPushed ${changes.length} field(s) to ${ref}.`);
