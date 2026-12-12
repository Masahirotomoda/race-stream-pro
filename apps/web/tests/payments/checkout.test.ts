import { describe, expect, it } from "vitest";
import {
  buildCheckoutSessionParams,
  canStartCheckout,
  checkoutDescription,
  checkoutExpiresAt,
  checkoutUrls,
  shouldReuseCheckoutSession,
  stripeCheckoutLocale,
  type CheckoutReservation,
} from "../../app/lib/payments/checkout";

const NOW = new Date("2026-01-05T09:00:00.000Z");

function reservation(overrides: Partial<CheckoutReservation> = {}): CheckoutReservation {
  return {
    id: "11111111-2222-3333-4444-555555555555",
    name: "Suzuka Round 3",
    total_price: 1980,
    status: "pending",
    payment_status: "unpaid",
    stripe_checkout_session_id: null,
    start_at: "2026-01-10T00:00:00.000Z",
    end_at: "2026-01-10T02:00:00.000Z",
    ...overrides,
  };
}

describe("canStartCheckout", () => {
  it("accepts a pending unpaid reservation and uses total_price as the amount", () => {
    expect(canStartCheckout(reservation())).toEqual({ ok: true, amount: 1980 });
  });

  it("rounds yen amounts (Stripe takes integers)", () => {
    expect(canStartCheckout(reservation({ total_price: 1980.4 }))).toEqual({
      ok: true,
      amount: 1980,
    });
  });

  it("rejects an already paid or refunded reservation", () => {
    expect(canStartCheckout(reservation({ payment_status: "paid" }))).toEqual({
      ok: false,
      reason: "already_paid",
    });
    expect(canStartCheckout(reservation({ payment_status: "refunded" }))).toEqual({
      ok: false,
      reason: "already_paid",
    });
  });

  it("rejects a reservation that is no longer pending or has no amount", () => {
    expect(canStartCheckout(reservation({ status: "confirmed" }))).toEqual({
      ok: false,
      reason: "not_pending",
    });
    expect(canStartCheckout(reservation({ total_price: null }))).toEqual({
      ok: false,
      reason: "missing_amount",
    });
    expect(canStartCheckout(reservation({ total_price: 10 }))).toEqual({
      ok: false,
      reason: "amount_too_small",
    });
    expect(canStartCheckout(reservation({ status: "cancelled" }))).toEqual({
      ok: false,
      reason: "cancelled",
    });
  });
});

describe("checkout urls", () => {
  it("returns to the reservation detail for success and cancel", () => {
    expect(checkoutUrls("https://rsp.example.com/", "abc")).toEqual({
      successUrl: "https://rsp.example.com/reservations/abc?payment=success",
      cancelUrl: "https://rsp.example.com/reservations/abc?payment=cancelled",
    });
  });
});

describe("buildCheckoutSessionParams", () => {
  const params = buildCheckoutSessionParams({
    reservation: reservation(),
    baseUrl: "https://rsp.example.com",
    customerEmail: "user@example.com",
    locale: "en-US",
    now: NOW,
  });

  it("charges the reservation total as a single JPY line item", () => {
    expect(params.mode).toBe("payment");
    expect(params.line_items).toHaveLength(1);
    const item = params.line_items![0];
    expect(item.quantity).toBe(1);
    expect(item.price_data!.currency).toBe("jpy");
    expect(item.price_data!.unit_amount).toBe(1980);
    expect(item.price_data!.product_data!.name).toContain("Suzuka Round 3");
  });

  it("leaves payment methods to the dashboard unless a configuration is given", () => {
    expect(params.payment_method_configuration).toBeUndefined();
    const pinned = buildCheckoutSessionParams({
      reservation: reservation(),
      baseUrl: "https://rsp.example.com",
      paymentMethodConfiguration: "pmc_test_1",
      now: NOW,
    });
    expect(pinned.payment_method_configuration).toBe("pmc_test_1");
  });

  it("links the session back to the reservation", () => {
    expect(params.client_reference_id).toBe(reservation().id);
    expect(params.metadata).toEqual({ reservation_id: reservation().id });
    expect(params.payment_intent_data!.metadata).toEqual({
      reservation_id: reservation().id,
    });
  });

  it("sends the user back to the detail page and uses the requested locale", () => {
    expect(params.success_url).toBe(
      `https://rsp.example.com/reservations/${reservation().id}?payment=success`
    );
    expect(params.cancel_url).toBe(
      `https://rsp.example.com/reservations/${reservation().id}?payment=cancelled`
    );
    expect(params.locale).toBe("en");
    expect(params.customer_email).toBe("user@example.com");
  });

  it("sets the expiry ~31 minutes out (Checkout requires at least 30)", () => {
    expect(params.expires_at).toBe(checkoutExpiresAt(NOW));
    expect(params.expires_at! - Math.floor(NOW.getTime() / 1000)).toBe(31 * 60);
  });

  it("does not enable automatic tax", () => {
    expect(params.automatic_tax).toBeUndefined();
  });

  it("refuses to build params for a reservation that cannot be paid", () => {
    expect(() =>
      buildCheckoutSessionParams({
        reservation: reservation({ payment_status: "paid" }),
        baseUrl: "https://rsp.example.com",
      })
    ).toThrow(/already_paid/);
  });
});

describe("session reuse", () => {
  it("reuses only an open session with a url", () => {
    expect(shouldReuseCheckoutSession({ status: "open", url: "https://checkout.stripe.com/x" })).toBe(
      true
    );
    expect(shouldReuseCheckoutSession({ status: "complete", url: "https://checkout.stripe.com/x" })).toBe(
      false
    );
    expect(shouldReuseCheckoutSession({ status: "open", url: null })).toBe(false);
    expect(shouldReuseCheckoutSession(null)).toBe(false);
  });
});

describe("helpers", () => {
  it("maps locales to Stripe checkout languages", () => {
    expect(stripeCheckoutLocale("ja-JP")).toBe("ja");
    expect(stripeCheckoutLocale("de")).toBe("de");
    expect(stripeCheckoutLocale("fr-CA")).toBe("fr");
    expect(stripeCheckoutLocale("it")).toBe("ja");
    expect(stripeCheckoutLocale(null)).toBe("ja");
  });

  it("describes the reserved period in the line item", () => {
    expect(checkoutDescription(reservation())).toContain("2026-01-10 00:00");
  });
});
