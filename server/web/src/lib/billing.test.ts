import { describe, expect, it } from "vitest";
import { describePlan, type Billing } from "./billing";

const NOW = Date.parse("2026-11-09T12:00:00Z");
const none: Billing = {
  plan: null,
  status: null,
  periodEnd: null,
  pastDueSince: null,
  cancelAtPeriodEnd: false,
  passUntil: null,
  roomAccess: false,
  hasCustomer: false,
};

describe("describePlan", () => {
  it("says plainly when phone rooms are closed, and offers a plan", () => {
    const v = describePlan(none, NOW);
    expect(v.line).toMatch(/No active plan/);
    expect(v.warn).toBe(true);
    expect(v.canSubscribe).toBe(true);
    expect(v.canManage).toBe(false);
  });

  it("calls the free period a trial", () => {
    expect(describePlan({ ...none, roomAccess: true }, NOW).line).toMatch(/^Trial/);
  });

  it("shows a live plan with its renewal, and no second subscription", () => {
    const v = describePlan(
      { ...none, plan: "managed", status: "active", periodEnd: "2026-12-09T12:00:00Z", roomAccess: true, hasCustomer: true },
      NOW,
    );
    expect(v.line).toMatch(/^Managed plan · renews/);
    expect(v.canSubscribe).toBe(false);
    expect(v.canManage).toBe(true);
    expect(v.canBuyOnce).toBe(true);
  });

  it("says a cancelled plan ends rather than renews", () => {
    const v = describePlan(
      { ...none, plan: "byok", status: "active", periodEnd: "2026-12-09T12:00:00Z", cancelAtPeriodEnd: true, roomAccess: true },
      NOW,
    );
    expect(v.line).toMatch(/· ends /);
  });

  it("warns about a failed payment without calling the plan gone", () => {
    const v = describePlan(
      { ...none, plan: "byok", status: "past_due", periodEnd: "2026-12-08T00:00:00Z", pastDueSince: "2026-11-08T00:00:00Z", roomAccess: true },
      NOW,
    );
    expect(v.line).toMatch(/payment failed/);
    // A week from when the card failed, not from the (already moved) period end.
    expect(v.line).toContain(new Date("2026-11-15T00:00:00Z").toLocaleDateString(undefined, { day: "numeric", month: "short" }));
    expect(v.warn).toBe(true);
    expect(v.canSubscribe).toBe(false);
  });

  it("says rooms are closed once the week of grace is over, and how to reopen them", () => {
    const v = describePlan(
      { ...none, plan: "byok", status: "past_due", pastDueSince: "2026-10-20T00:00:00Z", roomAccess: false, hasCustomer: true },
      NOW,
    );
    expect(v.line).toMatch(/phone rooms are closed/);
    expect(v.line).toMatch(/Manage billing/);
    expect(v.line).not.toMatch(/keep working until/);
  });

  it("keeps the grace when Stripe cancels before the week is out", () => {
    const v = describePlan(
      { ...none, plan: "managed", status: "canceled", pastDueSince: "2026-11-08T00:00:00Z", roomAccess: true },
      NOW,
    );
    expect(v.line).toMatch(/ended after failed payments/);
    expect(v.line).not.toMatch(/Trial/);
    expect(v.canSubscribe).toBe(true);
  });

  it("treats a cancelled subscription as no plan, but keeps the portal", () => {
    const v = describePlan({ ...none, plan: "byok", status: "canceled", hasCustomer: true }, NOW);
    expect(v.canSubscribe).toBe(true);
    expect(v.canManage).toBe(true);
    expect(v.warn).toBe(true);
  });

  it("shows an open Event Pass", () => {
    const v = describePlan({ ...none, passUntil: "2026-12-01T00:00:00Z", roomAccess: true }, NOW);
    expect(v.line).toMatch(/^Event Pass/);
    expect(v.canBuyOnce).toBe(true);
  });

  it("offers nothing to buy on a complimentary plan", () => {
    const v = describePlan({ ...none, plan: "comp", status: "active", roomAccess: true }, NOW);
    expect(v.line).toMatch(/Complimentary/);
    expect(v.canSubscribe).toBe(false);
    expect(v.canBuyOnce).toBe(false);
  });
});
