import { describe, expect, it } from "vitest";
import Stripe from "stripe";
import {
  planPaymentEffect,
  processStripeEvent,
  shouldReclaimStaleClaim,
  type ApplyResult,
  type WebhookStore,
} from "../../app/lib/payments/webhook";

const WEBHOOK_SECRET = "whsec_test_secret";

function checkoutCompletedEvent(
  session: Record<string, unknown> = {},
  eventId = "evt_checkout_1"
): Stripe.Event {
  return {
    id: eventId,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_1",
        object: "checkout.session",
        payment_status: "paid",
        payment_intent: "pi_test_1",
        amount_total: 1980,
        client_reference_id: "res_1",
        metadata: { reservation_id: "res_1" },
        ...session,
      },
    },
  } as unknown as Stripe.Event;
}

function paymentFailedEvent(eventId = "evt_failed_1"): Stripe.Event {
  return {
    id: eventId,
    object: "event",
    type: "payment_intent.payment_failed",
    data: {
      object: {
        id: "pi_test_2",
        object: "payment_intent",
        metadata: { reservation_id: "res_1" },
      },
    },
  } as unknown as Stripe.Event;
}

type FakeStore = WebhookStore & {
  claims: string[];
  released: string[];
  processed: string[];
  paid: Array<Parameters<WebhookStore["markPaid"]>[0]>;
  failed: Array<Parameters<WebhookStore["markFailed"]>[0]>;
  confirmed: string[];
  failOnce: boolean;
};

function makeStore(overrides: Partial<WebhookStore> = {}): FakeStore {
  const claimed = new Set<string>();
  const store: FakeStore = {
    claims: [],
    released: [],
    processed: [],
    paid: [],
    failed: [],
    confirmed: [],
    failOnce: false,
    async claimEvent({ eventId }) {
      store.claims.push(eventId);
      if (claimed.has(eventId)) return "duplicate";
      claimed.add(eventId);
      return "claimed";
    },
    async releaseEvent(eventId) {
      store.released.push(eventId);
      claimed.delete(eventId);
    },
    async markProcessed(eventId) {
      store.processed.push(eventId);
    },
    async markPaid(input): Promise<ApplyResult> {
      if (store.failOnce) {
        store.failOnce = false;
        throw new Error("db down");
      }
      store.paid.push(input);
      return "applied";
    },
    async markFailed(input): Promise<ApplyResult> {
      store.failed.push(input);
      return "applied";
    },
    async confirmReservation(reservationId) {
      store.confirmed.push(reservationId);
    },
    async fetchReceiptUrl() {
      return "https://pay.stripe.com/receipts/1";
    },
    ...overrides,
  };
  return store;
}

describe("payment effect planning", () => {
  it("maps a paid checkout session to a paid effect", () => {
    expect(planPaymentEffect(checkoutCompletedEvent())).toEqual({
      kind: "paid",
      reservationId: "res_1",
      paymentIntentId: "pi_test_1",
      amountPaid: 1980,
    });
  });

  it("falls back to client_reference_id when metadata is missing", () => {
    const effect = planPaymentEffect(checkoutCompletedEvent({ metadata: null }));
    expect(effect).toMatchObject({ kind: "paid", reservationId: "res_1" });
  });

  it("ignores a session that is not paid yet", () => {
    expect(planPaymentEffect(checkoutCompletedEvent({ payment_status: "unpaid" }))).toEqual({
      kind: "ignore",
      reason: "session_not_paid",
    });
  });

  it("ignores events without a reservation id", () => {
    expect(
      planPaymentEffect(checkoutCompletedEvent({ metadata: null, client_reference_id: null }))
    ).toEqual({ kind: "ignore", reason: "missing_reservation_id" });
  });

  it("maps a failed payment intent to a failed effect", () => {
    expect(planPaymentEffect(paymentFailedEvent())).toEqual({
      kind: "failed",
      reservationId: "res_1",
      paymentIntentId: "pi_test_2",
    });
  });

  it("ignores event types it does not handle", () => {
    const event = { ...checkoutCompletedEvent(), type: "customer.created" } as Stripe.Event;
    expect(planPaymentEffect(event)).toEqual({
      kind: "ignore",
      reason: "unhandled_event_type:customer.created",
    });
  });
});

describe("webhook processing", () => {
  it("marks the reservation paid and confirms it", async () => {
    const store = makeStore();
    const result = await processStripeEvent(checkoutCompletedEvent(), store);

    expect(result.status).toBe("processed");
    expect(store.paid).toEqual([
      {
        reservationId: "res_1",
        paymentIntentId: "pi_test_1",
        amountPaid: 1980,
        receiptUrl: "https://pay.stripe.com/receipts/1",
      },
    ]);
    expect(store.confirmed).toEqual(["res_1"]);
  });

  it("processes the same event only once (idempotent)", async () => {
    const store = makeStore();
    const event = checkoutCompletedEvent();

    expect((await processStripeEvent(event, store)).status).toBe("processed");
    expect((await processStripeEvent(event, store)).status).toBe("duplicate");

    expect(store.paid).toHaveLength(1);
    expect(store.confirmed).toHaveLength(1);
  });

  it("records a failed payment without confirming", async () => {
    const store = makeStore();
    const result = await processStripeEvent(paymentFailedEvent(), store);

    expect(result.status).toBe("processed");
    expect(store.failed).toEqual([{ reservationId: "res_1", paymentIntentId: "pi_test_2" }]);
    expect(store.confirmed).toEqual([]);
  });

  it("releases the event claim when applying fails, so Stripe can retry", async () => {
    const store = makeStore();
    store.failOnce = true;

    const first = await processStripeEvent(checkoutCompletedEvent(), store);
    expect(first.status).toBe("failed");
    expect(store.released).toEqual(["evt_checkout_1"]);
    expect(store.paid).toEqual([]);

    const second = await processStripeEvent(checkoutCompletedEvent(), store);
    expect(second.status).toBe("processed");
    expect(store.paid).toHaveLength(1);
  });

  it("does not confirm when the reservation no longer exists", async () => {
    const store = makeStore({
      async markPaid() {
        return "not_found";
      },
    });
    const result = await processStripeEvent(checkoutCompletedEvent(), store);
    expect(result.status).toBe("processed");
    expect(result.reason).toBe("reservation_not_found");
    expect(store.confirmed).toEqual([]);
  });

  it("claims but does not apply unhandled events", async () => {
    const store = makeStore();
    const event = { ...checkoutCompletedEvent(), type: "invoice.created" } as Stripe.Event;
    const result = await processStripeEvent(event, store);

    expect(result.status).toBe("ignored");
    expect(store.claims).toEqual(["evt_checkout_1"]);
    expect(store.paid).toEqual([]);
    expect(store.confirmed).toEqual([]);
  });

  it("returns failed when the event cannot be claimed (DB error)", async () => {
    const store = makeStore({
      async claimEvent() {
        return "error";
      },
    });
    const result = await processStripeEvent(checkoutCompletedEvent(), store);
    expect(result.status).toBe("failed");
    expect(result.reason).toBe("claim_failed");
  });
});

describe("signature verification", () => {
  const stripe = new Stripe("sk_test_dummy_key");
  const payload = JSON.stringify({
    id: "evt_sig_1",
    object: "event",
    type: "checkout.session.completed",
    data: { object: { id: "cs_1" } },
  });

  it("accepts a payload signed with the webhook secret", () => {
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: WEBHOOK_SECRET,
    });
    const event = stripe.webhooks.constructEvent(payload, header, WEBHOOK_SECRET);
    expect(event.id).toBe("evt_sig_1");
  });

  it("rejects a payload signed with another secret", () => {
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: "whsec_someone_else",
    });
    expect(() => stripe.webhooks.constructEvent(payload, header, WEBHOOK_SECRET)).toThrow();
  });

  it("rejects a tampered payload", () => {
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: WEBHOOK_SECRET,
    });
    const tampered = payload.replace("evt_sig_1", "evt_sig_2");
    expect(() => stripe.webhooks.constructEvent(tampered, header, WEBHOOK_SECRET)).toThrow();
  });

  it("rejects a missing signature", () => {
    expect(() => stripe.webhooks.constructEvent(payload, "", WEBHOOK_SECRET)).toThrow();
  });
});

describe("event claim recovery", () => {
  it("reclaims a claim left unprocessed for over a minute", () => {
    const now = new Date("2026-01-05T12:00:00.000Z");
    expect(
      shouldReclaimStaleClaim(
        { status: "received", received_at: "2026-01-05T11:58:00.000Z" },
        now
      )
    ).toBe(true);
    // まだ処理中の可能性がある新しい claim は触らない
    expect(
      shouldReclaimStaleClaim(
        { status: "received", received_at: "2026-01-05T11:59:30.000Z" },
        now
      )
    ).toBe(false);
  });

  it("never re-applies a processed event, even when it is old", () => {
    const now = new Date("2026-01-05T12:00:00.000Z");
    expect(
      shouldReclaimStaleClaim(
        { status: "processed", received_at: "2026-01-05T10:00:00.000Z" },
        now
      )
    ).toBe(false);
  });

  it("does not reclaim when the age is unknown", () => {
    const now = new Date("2026-01-05T12:00:00.000Z");
    expect(shouldReclaimStaleClaim({ status: "received", received_at: null }, now)).toBe(false);
    expect(shouldReclaimStaleClaim(null, now)).toBe(false);
  });

  it("marks a processed event so a redelivery becomes a duplicate", async () => {
    const store = makeStore();
    const event = checkoutCompletedEvent();

    expect((await processStripeEvent(event, store)).status).toBe("processed");
    expect(store.processed).toEqual(["evt_checkout_1"]);

    expect((await processStripeEvent(event, store)).status).toBe("duplicate");
    expect(store.processed).toHaveLength(1);
  });

  it("marks ignored events processed too (so Stripe stops resending them)", async () => {
    const store = makeStore();
    const event = { ...checkoutCompletedEvent(), type: "invoice.created" } as Stripe.Event;
    expect((await processStripeEvent(event, store)).status).toBe("ignored");
    expect(store.processed).toEqual(["evt_checkout_1"]);
  });

  it("does not mark processed when applying fails", async () => {
    const store = makeStore();
    store.failOnce = true;
    expect((await processStripeEvent(checkoutCompletedEvent(), store)).status).toBe("failed");
    expect(store.processed).toEqual([]);
  });

  it("confirms again when the payment row was already marked paid (retry path)", async () => {
    const store = makeStore({
      async markPaid() {
        return "already" as ApplyResult;
      },
    });
    const result = await processStripeEvent(checkoutCompletedEvent(), store);
    expect(result.status).toBe("processed");
    expect(store.confirmed).toEqual(["res_1"]);
  });
});

describe("delayed payment methods", () => {
  it("treats checkout.session.async_payment_succeeded as paid", () => {
    const event = {
      ...checkoutCompletedEvent({ payment_status: "unpaid", amount_total: 1980 }),
      id: "evt_async_1",
      type: "checkout.session.async_payment_succeeded",
    } as Stripe.Event;
    expect(planPaymentEffect(event)).toEqual({
      kind: "paid",
      reservationId: "res_1",
      paymentIntentId: "pi_test_1",
      amountPaid: 1980,
    });
  });

  it("maps checkout.session.async_payment_failed to a failed effect", () => {
    const event = {
      ...checkoutCompletedEvent({ payment_status: "unpaid" }),
      id: "evt_async_2",
      type: "checkout.session.async_payment_failed",
    } as Stripe.Event;
    expect(planPaymentEffect(event)).toEqual({
      kind: "failed",
      reservationId: "res_1",
      paymentIntentId: "pi_test_1",
    });
  });

  it("processes an async success end to end", async () => {
    const store = makeStore();
    const event = {
      ...checkoutCompletedEvent(),
      id: "evt_async_3",
      type: "checkout.session.async_payment_succeeded",
    } as Stripe.Event;
    expect((await processStripeEvent(event, store)).status).toBe("processed");
    expect(store.paid).toHaveLength(1);
    expect(store.confirmed).toEqual(["res_1"]);
  });
});
