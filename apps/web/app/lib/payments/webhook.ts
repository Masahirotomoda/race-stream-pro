import type Stripe from "stripe";

/**
 * Stripe webhook のイベントを「予約に対する効果」に落とす純粋ロジックと、
 * DB / Stripe を差し替えられる形のオーケストレーション。
 *
 * 署名検証は Route Handler 側（`stripe.webhooks.constructEvent`）で行う。
 * ここは「検証済みイベントをどう適用するか」だけを持ち、テストでは
 * インメモリの `WebhookStore` を差し込んで冪等性まで確認できるようにしている。
 */

export const HANDLED_EVENT_TYPES = [
  "checkout.session.completed",
  "payment_intent.payment_failed",
] as const;

export type PaymentEffect =
  | {
      kind: "paid";
      reservationId: string;
      paymentIntentId: string | null;
      amountPaid: number | null;
    }
  | { kind: "failed"; reservationId: string; paymentIntentId: string | null }
  | { kind: "ignore"; reason: string };

function metadataReservationId(object: unknown): string | null {
  const metadata = (object as { metadata?: Record<string, string> | null } | null)?.metadata;
  const value = metadata?.reservation_id;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** イベント 1 件から、予約に加える変更を決める。 */
export function planPaymentEffect(event: Stripe.Event): PaymentEffect {
  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    // カード決済が確定したセッションだけを入金扱いにする
    if (session.payment_status !== "paid") {
      return { kind: "ignore", reason: "session_not_paid" };
    }
    const reservationId =
      metadataReservationId(session) ??
      (typeof session.client_reference_id === "string" && session.client_reference_id.length > 0
        ? session.client_reference_id
        : null);
    if (!reservationId) return { kind: "ignore", reason: "missing_reservation_id" };
    const paymentIntent =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : (session.payment_intent as Stripe.PaymentIntent | null)?.id ?? null;
    return {
      kind: "paid",
      reservationId,
      paymentIntentId: paymentIntent,
      amountPaid:
        typeof session.amount_total === "number" && Number.isFinite(session.amount_total)
          ? session.amount_total
          : null,
    };
  }

  if (event.type === "payment_intent.payment_failed") {
    const intent = event.data.object as Stripe.PaymentIntent;
    const reservationId = metadataReservationId(intent);
    if (!reservationId) return { kind: "ignore", reason: "missing_reservation_id" };
    return { kind: "failed", reservationId, paymentIntentId: intent.id };
  }

  return { kind: "ignore", reason: `unhandled_event_type:${event.type}` };
}

export type ClaimResult = "claimed" | "duplicate" | "error";
export type ApplyResult = "applied" | "already" | "not_found";

/**
 * webhook の副作用をまとめた境界。Route Handler では Supabase と Stripe、
 * テストではインメモリ実装を渡す。
 */
export type WebhookStore = {
  claimEvent(input: {
    eventId: string;
    type: string;
    reservationId: string | null;
  }): Promise<ClaimResult>;
  releaseEvent(eventId: string): Promise<void>;
  markPaid(input: {
    reservationId: string;
    paymentIntentId: string | null;
    amountPaid: number | null;
    receiptUrl: string | null;
  }): Promise<ApplyResult>;
  markFailed(input: {
    reservationId: string;
    paymentIntentId: string | null;
  }): Promise<ApplyResult>;
  /** 入金済みの予約を confirmed にし、VM プランなら払い出しジョブを積む（冪等）。 */
  confirmReservation(reservationId: string): Promise<void>;
  /** Stripe のレシート URL（取得できなければ null）。 */
  fetchReceiptUrl(paymentIntentId: string): Promise<string | null>;
};

export type ProcessResult = {
  status: "processed" | "duplicate" | "ignored" | "failed";
  eventId: string;
  type: string;
  reason?: string;
};

/**
 * 検証済みイベントを適用する。
 *
 * 冪等性: 先にイベント ID を確保（claim）し、同じ ID の 2 回目は `duplicate`。
 * 途中で失敗したら claim を解放して例外を返し、Stripe の再送でやり直せるようにする。
 */
export async function processStripeEvent(
  event: Stripe.Event,
  store: WebhookStore
): Promise<ProcessResult> {
  const effect = planPaymentEffect(event);
  const reservationId = effect.kind === "ignore" ? null : effect.reservationId;

  const claim = await store.claimEvent({
    eventId: event.id,
    type: event.type,
    reservationId,
  });
  if (claim === "duplicate") {
    return { status: "duplicate", eventId: event.id, type: event.type };
  }
  if (claim === "error") {
    return { status: "failed", eventId: event.id, type: event.type, reason: "claim_failed" };
  }

  try {
    if (effect.kind === "ignore") {
      return { status: "ignored", eventId: event.id, type: event.type, reason: effect.reason };
    }

    if (effect.kind === "paid") {
      const receiptUrl = effect.paymentIntentId
        ? await store.fetchReceiptUrl(effect.paymentIntentId)
        : null;
      const applied = await store.markPaid({
        reservationId: effect.reservationId,
        paymentIntentId: effect.paymentIntentId,
        amountPaid: effect.amountPaid,
        receiptUrl,
      });
      if (applied === "not_found") {
        return {
          status: "processed",
          eventId: event.id,
          type: event.type,
          reason: "reservation_not_found",
        };
      }
      // 入金の記録が済んでいれば、確定処理は何度呼んでも同じ結果になる
      await store.confirmReservation(effect.reservationId);
      return { status: "processed", eventId: event.id, type: event.type };
    }

    const applied = await store.markFailed({
      reservationId: effect.reservationId,
      paymentIntentId: effect.paymentIntentId,
    });
    return {
      status: "processed",
      eventId: event.id,
      type: event.type,
      ...(applied === "not_found" ? { reason: "reservation_not_found" } : {}),
    };
  } catch (e) {
    await store.releaseEvent(event.id);
    return {
      status: "failed",
      eventId: event.id,
      type: event.type,
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}
