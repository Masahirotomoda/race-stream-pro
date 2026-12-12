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
  // 遅延決済（Konbini 等）の入金・失敗は completed の後に別イベントで届く
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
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

/** Checkout Session から予約 ID を引く（metadata 優先、client_reference_id にフォールバック）。 */
function sessionReservationId(session: Stripe.Checkout.Session): string | null {
  const fromMetadata = metadataReservationId(session);
  if (fromMetadata) return fromMetadata;
  return typeof session.client_reference_id === "string" && session.client_reference_id.length > 0
    ? session.client_reference_id
    : null;
}

function sessionPaymentIntentId(session: Stripe.Checkout.Session): string | null {
  return typeof session.payment_intent === "string"
    ? session.payment_intent
    : (session.payment_intent as Stripe.PaymentIntent | null)?.id ?? null;
}

/** セッションが入金済みのときの効果（completed / async_payment_succeeded 共通）。 */
function paidEffectFromSession(session: Stripe.Checkout.Session): PaymentEffect {
  const reservationId = sessionReservationId(session);
  if (!reservationId) return { kind: "ignore", reason: "missing_reservation_id" };
  return {
    kind: "paid",
    reservationId,
    paymentIntentId: sessionPaymentIntentId(session),
    amountPaid:
      typeof session.amount_total === "number" && Number.isFinite(session.amount_total)
        ? session.amount_total
        : null,
  };
}

/** イベント 1 件から、予約に加える変更を決める。 */
export function planPaymentEffect(event: Stripe.Event): PaymentEffect {
  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    // カード決済が確定したセッションだけを入金扱いにする。
    // 遅延決済はこの時点で unpaid のまま届き、後日の入金は async_payment_succeeded で拾う。
    if (session.payment_status !== "paid") {
      return { kind: "ignore", reason: "session_not_paid" };
    }
    return paidEffectFromSession(session);
  }

  if (event.type === "checkout.session.async_payment_succeeded") {
    // Stripe が「入金された」と判断したイベントなので payment_status は見ない
    return paidEffectFromSession(event.data.object as Stripe.Checkout.Session);
  }

  if (event.type === "checkout.session.async_payment_failed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const reservationId = sessionReservationId(session);
    if (!reservationId) return { kind: "ignore", reason: "missing_reservation_id" };
    return {
      kind: "failed",
      reservationId,
      paymentIntentId: sessionPaymentIntentId(session),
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

/** 未処理のまま残った claim を再適用してよいと判断するまでの経過時間。 */
export const STALE_CLAIM_MS = 60_000;

/**
 * 再送されてきたイベントが「claim したまま落ちた」残骸か（純粋関数）。
 *
 * 処理済みなら再適用しない。未処理でも、まだ処理中の可能性がある新しい claim
 * （1 分以内）は触らない。`received_at` が読めない行は安全側で再適用しない。
 */
export function shouldReclaimStaleClaim(
  claim: { status?: string | null; received_at?: string | null } | null | undefined,
  now: Date,
  minAgeMs: number = STALE_CLAIM_MS
): boolean {
  if (!claim) return false;
  if (claim.status === "processed") return false;
  if (!claim.received_at) return false;
  const received = new Date(claim.received_at).getTime();
  if (!Number.isFinite(received)) return false;
  return now.getTime() - received >= minAgeMs;
}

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
  /** 適用が終わったイベントを processed にする（再送で再適用しないため）。 */
  markProcessed(eventId: string): Promise<void>;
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

async function applyEffect(
  effect: PaymentEffect,
  event: Stripe.Event,
  store: WebhookStore
): Promise<ProcessResult> {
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
}

/**
 * 検証済みイベントを適用する。
 *
 * 冪等性: 先にイベント ID を確保（claim）し、同じ ID の 2 回目は `duplicate`。
 * 途中で失敗したら claim を解放して例外を返し、Stripe の再送でやり直せるようにする。
 * 適用が終わったら `markProcessed` を呼ぶ。プロセスが落ちて claim だけ残った場合は、
 * Store 側が `shouldReclaimStaleClaim` で古い未処理 claim を取り直す。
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
    const result = await applyEffect(effect, event, store);
    // 正常に終わった（ignore 含む）イベントは processed にし、再送で再適用しない
    await store.markProcessed(event.id);
    return result;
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
