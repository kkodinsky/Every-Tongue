/// What an organization has paid for, as the console shows it. The truth is
/// Stripe's, copied into `churches` by api/stripe-webhook.ts; this only reads
/// that copy and says it in words an operator can act on.

export interface Billing {
  plan: "byok" | "managed" | "comp" | null;
  /// Stripe's subscription status: active, trialing, past_due, canceled, …
  status: string | null;
  /// When the paid period ends (a subscription renews then, or stops).
  periodEnd: string | null;
  /// When the subscription's card started failing; the 7-day grace runs from
  /// here (Stripe moves periodEnd forward whether or not renewal was paid).
  pastDueSince: string | null;
  /// Cancelled, effective at periodEnd.
  cancelAtPeriodEnd: boolean;
  /// An Event Pass keeps phone rooms open until then.
  passUntil: string | null;
  /// Whether the server will open a phone room for this organization now
  /// (Postgres `room_access`, the same answer api/signal.ts acts on).
  roomAccess: boolean;
  /// Whether Stripe knows this organization, so its portal can be opened.
  hasCustomer: boolean;
}

export type BillingProduct = "byok" | "managed" | "pass" | "hours";

export interface PlanView {
  /// One line: what this organization has, and what that means for phones.
  line: string;
  /// The line is a problem the operator should act on (warning colour).
  warn: boolean;
  /// May start a new subscription (no live one on file, not comp).
  canSubscribe: boolean;
  /// May buy one-off things: an Event Pass or language-hours (not comp).
  canBuyOnce: boolean;
  /// Has a Stripe customer, so "Manage billing" leads somewhere.
  canManage: boolean;
}

const LIVE = new Set(["active", "trialing", "past_due"]);
/// How long phones keep working after a failed renewal (room_access).
const PAST_DUE_GRACE_DAYS = 7;

function day(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function describePlan(billing: Billing, now = Date.now()): PlanView {
  const subscribed = billing.plan !== null && billing.plan !== "comp" && LIVE.has(billing.status ?? "");
  const passOpen = billing.passUntil !== null && Date.parse(billing.passUntil) > now;
  const comp = billing.plan === "comp";
  const base = {
    canSubscribe: !subscribed && !comp,
    canBuyOnce: !comp,
    canManage: billing.hasCustomer,
  };
  const name = billing.plan === "managed" ? "Managed plan" : "Self-serve plan";

  if (billing.plan === "comp") {
    return { ...base, line: "Complimentary plan · everything included", warn: false };
  }
  const graceEnd = billing.pastDueSince ? Date.parse(billing.pastDueSince) + PAST_DUE_GRACE_DAYS * 86_400_000 : null;
  if (subscribed && billing.status === "past_due") {
    if (!billing.roomAccess) {
      return {
        ...base,
        line: `${name} · the last payment failed and phone rooms are closed — pay it under Manage billing to reopen them`,
        warn: true,
      };
    }
    const until = graceEnd !== null && graceEnd > now ? ` — phones keep working until ${day(new Date(graceEnd).toISOString())}` : "";
    return { ...base, line: `${name} · the last payment failed, update your card under Manage billing${until}`, warn: true };
  }
  // Stripe gave up on the card (cancelled or unpaid) inside the week of grace
  // that started at the first failure: rooms still open, but not for long.
  if (
    !subscribed &&
    billing.roomAccess &&
    !passOpen &&
    (billing.plan === "byok" || billing.plan === "managed") &&
    graceEnd !== null &&
    graceEnd > now
  ) {
    return {
      ...base,
      line: `${name} · ended after failed payments — phones keep working until ${day(new Date(graceEnd).toISOString())}; choose a plan to continue`,
      warn: true,
    };
  }
  if (subscribed && billing.roomAccess) {
    if (billing.cancelAtPeriodEnd) {
      const ends = billing.periodEnd ? ` · ends ${day(billing.periodEnd)}` : " · cancelled";
      return { ...base, line: `${name}${ends}`, warn: false };
    }
    const renews = billing.periodEnd ? ` · renews ${day(billing.periodEnd)}` : "";
    return { ...base, line: `${name}${renews}`, warn: false };
  }
  if (subscribed) {
    return { ...base, line: `${name} · waiting for the first payment to clear`, warn: true };
  }
  if (passOpen) {
    return { ...base, line: `Event Pass · phone rooms open until ${day(billing.passUntil!)}`, warn: false };
  }
  if (billing.roomAccess) {
    return { ...base, line: "Trial · phones and included time to try it, for 14 days", warn: false };
  }
  return {
    ...base,
    line: "No active plan · phone rooms are closed until you choose one",
    warn: true,
  };
}
