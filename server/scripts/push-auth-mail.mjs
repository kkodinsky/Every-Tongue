#!/usr/bin/env node
/// Push the account-email setup — SMTP, templates, subjects, password minimum —
/// to the hosted Supabase project, and nothing else.
///
/// `supabase config push` would do this too, but it overwrites the project's
/// ENTIRE auth configuration from config.toml, and DEPLOY.md records how that
/// once reset site_url to 127.0.0.1. Until the whole [auth] block has been
/// audited against the dashboard, this pushes only the fields the repo is the
/// source of truth for. On 2026-09-03 the hosted project still had Supabase's
/// stock recovery email, a 6-character minimum and no custom SMTP, so the
/// templates in supabase/templates/ had never actually been applied.
///
/// ORDER MATTERS, and Supabase enforces it: on the free tier the templates
/// cannot be changed while mail still goes through Supabase's own sender
/// ("Email template modification is not available for free tier projects using
/// the default email provider"). So SMTP goes first, in its own request, and
/// the templates follow. The SMTP host, port, user and sender come from
/// config.toml's [auth.email.smtp]; only the password is taken from outside the
/// repo — RESEND_SMTP_PASSWORD in the environment or in server/.env.local, the
/// same place config.toml's `env(RESEND_SMTP_PASSWORD)` reads it for local runs.
/// The API never reads the password back, so it cannot be diffed; whenever one
/// is available it is re-sent on every --apply. That is the only way a rotated
/// Resend key ever reaches the project.
///
///   SUPABASE_ACCESS_TOKEN=sbp_… node scripts/push-auth-mail.mjs          # show the diff
///   SUPABASE_ACCESS_TOKEN=sbp_… node scripts/push-auth-mail.mjs --apply  # push it
///
/// The token is a personal access token (supabase.com → Account → Access
/// Tokens), the same kind the CLI logs in with. The project ref is read from
/// supabase/.temp/project-ref, which `supabase link` writes. The Resend domain
/// must already be verified (DEPLOY.md, "Account email", steps 1–3): an
/// unverified domain refuses to send, and nothing here can tell.
import { existsSync, readFileSync } from "node:fs";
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

// Subjects, SMTP settings and the password minimum come from config.toml so
// there is exactly one place to change them; the markup from the templates.
const toml = read("supabase/config.toml");
const tomlValue = (section, key) => {
  const block = toml.match(new RegExp(`\\[${section.replaceAll(".", "\\.")}\\]\\n([\\s\\S]*?)(?:\\n\\[|$)`));
  const line = block?.[1].match(new RegExp(`^${key} = (.+)$`, "m"));
  if (!line) throw new Error(`no ${key} in [${section}] of config.toml`);
  return line[1].replace(/^"(.*)"$/, "$1");
};
const minLength = Number(toml.match(/^minimum_password_length = (\d+)/m)?.[1]);
if (!Number.isInteger(minLength)) throw new Error("no minimum_password_length in config.toml");

/// The one secret. Environment first; then the gitignored env file, parsed
/// only as far as one KEY=VALUE line, so this script never learns dotenv.
function resendPassword() {
  if (process.env.RESEND_SMTP_PASSWORD) return process.env.RESEND_SMTP_PASSWORD;
  const file = resolve(root, "server/.env.local");
  if (!existsSync(file)) return null;
  const line = readFileSync(file, "utf8").match(/^RESEND_SMTP_PASSWORD=(.+)$/m);
  return line ? line[1].trim().replace(/^["'](.*)["']$/, "$1") : null;
}

const kinds = ["recovery", "confirmation", "invite", "email_change"];
const mail = { password_min_length: minLength };
for (const kind of kinds) {
  mail[`mailer_templates_${kind}_content`] = read(`supabase/templates/${kind}.html`);
  mail[`mailer_subjects_${kind}`] = tomlValue(`auth.email.template.${kind}`, "subject");
}
const smtp = {
  smtp_host: tomlValue("auth.email.smtp", "host"),
  smtp_port: tomlValue("auth.email.smtp", "port"),
  smtp_user: tomlValue("auth.email.smtp", "user"),
  smtp_admin_email: tomlValue("auth.email.smtp", "admin_email"),
  smtp_sender_name: tomlValue("auth.email.smtp", "sender_name"),
};

const api = `https://api.supabase.com/v1/projects/${ref}/config/auth`;
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
const apply = process.argv.includes("--apply");

const current = await fetch(api, { headers }).then(async (r) => {
  if (!r.ok) throw new Error(`GET ${r.status}: ${await r.text()}`);
  return r.json();
});

const show = (v) => (typeof v === "string" && v.length > 60 ? `${v.length} chars` : JSON.stringify(v));
const diff = (desired) =>
  Object.entries(desired).filter(([key, value]) => String(current[key] ?? "") !== String(value));

async function patch(fields) {
  const response = await fetch(api, { method: "PATCH", headers, body: JSON.stringify(fields) });
  if (!response.ok) throw new Error(`PATCH ${response.status}: ${await response.text()}`);
}

/// Print one section's diff and, under --apply, PATCH it. `extra` rides along
/// in the request without appearing in the diff — that is the SMTP password,
/// which the API never returns and so can never be compared.
async function pushSection(label, changes, extra = {}) {
  const fields = { ...Object.fromEntries(changes), ...extra };
  if (Object.keys(fields).length === 0) {
    console.log(`${label}: nothing to change.`);
    return;
  }
  if (changes.length > 0) {
    console.log(`${label}:`);
    for (const [key, value] of changes) console.log(`  ${key}: ${show(current[key] ?? null)} → ${show(value)}`);
  }
  if (apply) {
    await patch(fields);
    console.log("  pushed.");
  }
}

// ---- 1. SMTP ---------------------------------------------------------------
// Before the templates, always (see the header). Host, port, user and sender are
// diffed; the password is sent whenever there is one, because a rotated key
// with everything else unchanged looks exactly like "nothing to do" from here.
const smtpChanges = diff(smtp);
const password = resendPassword();
if (!password && smtpChanges.length > 0) {
  console.log(
    "RESEND_SMTP_PASSWORD is not set (environment or server/.env.local), so SMTP cannot be\n" +
      "pushed — and on the free tier the templates below cannot be changed until it is.\n" +
      "Create an API key at resend.com → API Keys (the domain must be verified first;\n" +
      "DEPLOY.md, \"Account email\") and re-run with RESEND_SMTP_PASSWORD=re_… in front.",
  );
  process.exit(1);
}
if (password) {
  console.log(`SMTP: ${apply ? "re-sending" : "would re-send"} the password (it cannot be compared).`);
} else {
  console.log("SMTP: RESEND_SMTP_PASSWORD is not set, so the password is not re-sent.");
}
await pushSection("SMTP", smtpChanges, password ? { smtp_pass: password } : {});

// ---- 2. Templates, subjects, password minimum --------------------------------
const mailChanges = diff(mail);
await pushSection("Mail templates", mailChanges);

if (!apply && (smtpChanges.length > 0 || mailChanges.length > 0 || password)) {
  console.log("\nDry run. Re-run with --apply to push these.");
} else if (apply) {
  console.log(
    `\nDone. Now send yourself a reset from the console's sign-in door and read it on a phone` +
      ` (DEPLOY.md, "Account email", step 5).`,
  );
}
