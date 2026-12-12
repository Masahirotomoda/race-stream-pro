import { describe, expect, it } from "vitest";
import {
  buildRefundParams,
  canRefund,
  cancellationRefundDecision,
} from "../../app/lib/payments/refund";

const START = "2026-01-10T00:00:00.000Z";
const HOUR = 60 * 60 * 1000;

describe("cancellation refund policy", () => {
  it("refunds a paid reservation cancelled at or before the 24h cutoff", () => {
    const exactly = new Date(new Date(START).getTime() - 24 * HOUR);
    expect(cancellationRefundDecision({ startAt: START, now: exactly, paymentStatus: "paid" })).toEqual(
      { refund: true, reason: "before_cutoff" }
    );
    const earlier = new Date(new Date(START).getTime() - 48 * HOUR);
    expect(cancellationRefundDecision({ startAt: START, now: earlier, paymentStatus: "paid" })).toEqual(
      { refund: true, reason: "before_cutoff" }
    );
  });

  it("does not refund a paid reservation cancelled after the cutoff", () => {
    const justInside = new Date(new Date(START).getTime() - 24 * HOUR + 1);
    expect(
      cancellationRefundDecision({ startAt: START, now: justInside, paymentStatus: "paid" })
    ).toEqual({ refund: false, reason: "after_cutoff" });
  });

  it("does not refund once the reservation has started", () => {
    expect(
      cancellationRefundDecision({
        startAt: START,
        now: new Date(new Date(START).getTime() + 1),
        paymentStatus: "paid",
      })
    ).toEqual({ refund: false, reason: "already_started" });
  });

  it("never refunds an unpaid reservation", () => {
    const early = new Date(new Date(START).getTime() - 48 * HOUR);
    for (const paymentStatus of ["unpaid", "failed", "refunded", null]) {
      expect(cancellationRefundDecision({ startAt: START, now: early, paymentStatus })).toEqual({
        refund: false,
        reason: "not_paid",
      });
    }
  });

  it("takes the cutoff as a parameter so it can be changed later", () => {
    const twoHoursBefore = new Date(new Date(START).getTime() - 2 * HOUR);
    expect(
      cancellationRefundDecision({
        startAt: START,
        now: twoHoursBefore,
        paymentStatus: "paid",
        cutoffHours: 1,
      })
    ).toEqual({ refund: true, reason: "before_cutoff" });
  });
});

describe("admin refund guard", () => {
  it("allows a paid reservation with a payment intent", () => {
    expect(canRefund({ paymentStatus: "paid", paymentIntentId: "pi_123" })).toEqual({ ok: true });
  });

  it("rejects anything else", () => {
    expect(canRefund({ paymentStatus: "unpaid", paymentIntentId: "pi_123" })).toEqual({
      ok: false,
      reason: "not_paid",
    });
    expect(canRefund({ paymentStatus: "refunded", paymentIntentId: "pi_123" })).toEqual({
      ok: false,
      reason: "already_refunded",
    });
    expect(canRefund({ paymentStatus: "paid", paymentIntentId: null })).toEqual({
      ok: false,
      reason: "missing_payment_intent",
    });
  });
});

describe("refund params", () => {
  it("refunds the whole payment intent by default", () => {
    expect(buildRefundParams({ reservationId: "res_1", paymentIntentId: "pi_123" })).toEqual({
      payment_intent: "pi_123",
      reason: "requested_by_customer",
      metadata: { reservation_id: "res_1" },
    });
  });

  it("passes an explicit amount when given", () => {
    const params = buildRefundParams({
      reservationId: "res_1",
      paymentIntentId: "pi_123",
      amount: 1980,
    });
    expect(params.amount).toBe(1980);
  });
});
