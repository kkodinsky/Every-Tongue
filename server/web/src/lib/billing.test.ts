import { describe, expect, it } from "vitest";
import { describePlan, type Billing } from "./billing";

const NOW = Date.parse("2026-11-09T12:00:00Z");
const none: Billing = {
  plan: null,
  status: null,
  periodEnd: null,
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
    expect(v.canBuyHours).toBe(true);
  });

  it("warns about a failed payment without calling the plan gone", () => {
    const v = describePlan({ ...none, plan: "byok", status: "past_due", periodEnd: "2026-11-08T00:00:00Z", roomAccess: true }, NOW);
    expect(v.line).toMatch(/payment failed/);
    expect(v.warn).toBe(true);
    expect(v.canSubscribe).toBe(false);
  });

  it("treats a cancelled subscription as no plan, but keeps the portal", () => {
    const v = describePlan({ ...none, plan: "byok", status: "canceled", hasCustomer: true }, NOW);
    expect(v.canSubscribe).toBe(true);
    expect(v.canManage).toBe(true);
    expect(v.warn).toBe(true);
  });

  it("shows an open Event Pass and offers more hours on it", () => {
    const v = describePlan({ ...none, passUntil: "2026-12-01T00:00:00Z", roomAccess: true }, NOW);
    expect(v.line).toMatch(/^Event Pass/);
    expect(v.canBuyHours).toBe(true);
    expect(describePlan({ ...none, passUntil: "2026-11-01T00:00:00Z" }, NOW).canBuyHours).toBe(false);
  });

  it("offers nothing to buy on a complimentary plan", () => {
    const v = describePlan({ ...none, plan: "comp", status: "active", roomAccess: true }, NOW);
    expect(v.line).toMatch(/Complimentary/);
    expect(v.canSubscribe).toBe(false);
  });
});
