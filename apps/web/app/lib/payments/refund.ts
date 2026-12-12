import type Stripe from "stripe";
import { REFUND_CUTOFF_HOURS } from "./config";

export { REFUND_CUTOFF_HOURS };

export type CancellationRefundReason =
  | "not_paid"
  | "before_cutoff"
  | "after_cutoff"
  | "already_started";

export type CancellationRefundDecision = {
  refund: boolean;
  reason: CancellationRefundReason;
};

/**
 * 利用者キャンセル時の返金判定（純粋関数）。
 *
 * - 入金済みで、開始 24 時間前までなら全額返金
 * - 開始 24 時間前を過ぎていたら返金なし
 * - 未入金なら返金処理そのものを行わない
 *
 * 閾値は `REFUND_CUTOFF_HOURS` を渡せば差し替えられる（既定 24 時間）。
 */
export function cancellationRefundDecision(args: {
  startAt: string;
  now: Date;
  paymentStatus: string | null;
  cutoffHours?: number;
}): CancellationRefundDecision {
  if (args.paymentStatus !== "paid") {
    return { refund: false, reason: "not_paid" };
  }
  const start = new Date(args.startAt).getTime();
  if (!Number.isFinite(start)) return { refund: false, reason: "already_started" };
  const cutoffHours = args.cutoffHours ?? REFUND_CUTOFF_HOURS;
  const cutoff = start - cutoffHours * 60 * 60 * 1000;
  const now = args.now.getTime();
  if (now > start) return { refund: false, reason: "already_started" };
  if (now <= cutoff) return { refund: true, reason: "before_cutoff" };
  return { refund: false, reason: "after_cutoff" };
}

/** 管理画面から返金できる状態か。 */
export function canRefund(args: {
  paymentStatus: string | null;
  paymentIntentId: string | null;
}): { ok: true } | { ok: false; reason: "not_paid" | "already_refunded" | "missing_payment_intent" } {
  if (args.paymentStatus === "refunded") return { ok: false, reason: "already_refunded" };
  if (args.paymentStatus !== "paid") return { ok: false, reason: "not_paid" };
  if (!args.paymentIntentId) return { ok: false, reason: "missing_payment_intent" };
  return { ok: true };
}

/** 返金 API に渡すパラメータ（全額返金）。 */
export function buildRefundParams(args: {
  reservationId: string;
  paymentIntentId: string;
  amount?: number | null;
  reason?: Stripe.RefundCreateParams.Reason;
}): Stripe.RefundCreateParams {
  return {
    payment_intent: args.paymentIntentId,
    ...(typeof args.amount === "number" && args.amount > 0 ? { amount: args.amount } : {}),
    reason: args.reason ?? "requested_by_customer",
    metadata: { reservation_id: args.reservationId },
  };
}
