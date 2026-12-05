/// Public identity of this deployment, baked in at build time.
///
/// `VITE_PUBLIC_SITE_HOST` is the host shown to operators (no scheme), and
/// `VITE_CONTACT_EMAIL` is the address those screens tell them to write to.
/// Both default to generic placeholders so a checkout of this repository does
/// not speak for someone else's deployment. A production build sets the real
/// values and the sentences come out as that deployment's own.

const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function hostOrDefault(value: string): string {
  // A scheme or a path would change "choose a plan at <host>" into a different
  // sentence than the one a production build with the host set produces.
  // Host only.
  if (!value || /[\s/]/.test(value) || value.includes("://")) return "example.com";
  return value;
}

export const PUBLIC_SITE_HOST = hostOrDefault(trimmed(import.meta.env.VITE_PUBLIC_SITE_HOST));

export const CONTACT_EMAIL = EMAIL.test(trimmed(import.meta.env.VITE_CONTACT_EMAIL))
  ? trimmed(import.meta.env.VITE_CONTACT_EMAIL)
  : "hello@example.com";

/// Whether this deployment sells plans: the $29 phone-room plan, the 14-day
/// trial, Event Passes and the free 30 minutes on the deployment's own key.
/// OFF unless the build sets `VITE_BILLING_ENABLED=true`. Every Tongue is free
/// and open source first; the billing code stays so a hosted tier can be
/// switched back on, and `api/` reads the same variable so the console and the
/// server never disagree about it.
/// A function rather than a constant so a test can stub the variable.
export function billingEnabled(): boolean {
  return trimmed(import.meta.env.VITE_BILLING_ENABLED).toLowerCase() === "true";
}
