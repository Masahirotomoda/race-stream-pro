import { describe, expect, it } from "vitest";
import {
  isUnpaidExpired,
  selectUnpaidExpired,
  sessionBlocksAutoCancel,
  type UnpaidCandidate,
} from "../../app/lib/payments/expiry";

const NOW = new Date("2026-01-05T12:00:00.000Z");

function row(overrides: Partial<UnpaidCandidate> = {}): UnpaidCandidate {
  return {
    id: "res_1",
    status: "pending",
    payment_status: "unpaid",
    created_at: "2026-01-05T11:30:00.000Z", // 30 minutes ago
    stripe_checkout_session_id: "cs_test_1",
    ...overrides,
  };
}

describe("unpaid expiry", () => {
  it("expires a pending unpaid reservation after 30 minutes", () => {
    // ちょうど 30 分前はキャンセル対象、1 秒足りなければ対象外
    expect(isUnpaidExpired(row(), NOW)).toBe(true);
    expect(isUnpaidExpired(row({ created_at: "2026-01-05T11:30:01.000Z" }), NOW)).toBe(false);
  });

  it("treats a missing payment_status as unpaid", () => {
    expect(isUnpaidExpired(row({ payment_status: null }), NOW)).toBe(true);
  });

  it("never touches confirmed reservations (manual confirmation stays)", () => {
    expect(isUnpaidExpired(row({ status: "confirmed" }), NOW)).toBe(false);
  });

  it("sweeps a reservation whose card payment failed (no money received)", () => {
    expect(isUnpaidExpired(row({ payment_status: "failed" }), NOW)).toBe(true);
  });

  it("never touches paid or refunded reservations", () => {
    for (const payment_status of ["paid", "refunded"]) {
      expect(isUnpaidExpired(row({ payment_status }), NOW)).toBe(false);
    }
  });

  it("lets the TTL be overridden", () => {
    const created = "2026-01-05T11:45:00.000Z"; // 15 minutes ago
    expect(isUnpaidExpired(row({ created_at: created }), NOW)).toBe(false);
    expect(isUnpaidExpired(row({ created_at: created }), NOW, 10)).toBe(true);
  });

  it("selects only the expired rows from a batch", () => {
    const rows = [
      row({ id: "old", created_at: "2026-01-05T11:00:00.000Z" }),
      row({ id: "fresh", created_at: "2026-01-05T11:59:00.000Z" }),
      row({ id: "confirmed", status: "confirmed", created_at: "2026-01-05T10:00:00.000Z" }),
      row({ id: "paid", payment_status: "paid", created_at: "2026-01-05T10:00:00.000Z" }),
    ];
    expect(selectUnpaidExpired(rows, NOW).map((r) => r.id)).toEqual(["old"]);
  });
});

describe("checkout session guard", () => {
  it("blocks auto-cancel when the session is paid or complete", () => {
    expect(sessionBlocksAutoCancel({ status: "complete", payment_status: "unpaid" })).toBe(true);
    expect(sessionBlocksAutoCancel({ status: "open", payment_status: "paid" })).toBe(true);
    expect(sessionBlocksAutoCancel({ status: "open", payment_status: "unpaid" })).toBe(false);
    expect(sessionBlocksAutoCancel({ status: "expired", payment_status: "unpaid" })).toBe(false);
    expect(sessionBlocksAutoCancel(null)).toBe(false);
  });
});
