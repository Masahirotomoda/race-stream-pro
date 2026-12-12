import type Stripe from "stripe";
import { MIN_CHECKOUT_AMOUNT_JPY, PAYMENT_CURRENCY } from "./config";

/** Checkout Session を作るのに必要な予約の情報（DB の reservations 行のサブセット）。 */
export type CheckoutReservation = {
  id: string;
  name: string;
  total_price: number | null;
  status: string;
  payment_status: string | null;
  stripe_checkout_session_id: string | null;
  start_at: string;
  end_at: string;
};

export type CheckoutDecision =
  | { ok: true; amount: number }
  | {
      ok: false;
      reason: "missing_amount" | "amount_too_small" | "already_paid" | "not_pending" | "cancelled";
    };

/**
 * 決済を始めてよい予約か。
 * - 未払い（unpaid / null）で、まだ確定していない pending のみ
 * - 金額は税込の total_price をそのまま使う（消費税の上乗せはしない）
 */
export function canStartCheckout(reservation: CheckoutReservation): CheckoutDecision {
  if (reservation.status === "cancelled") return { ok: false, reason: "cancelled" };
  if (reservation.payment_status === "paid") return { ok: false, reason: "already_paid" };
  if (reservation.payment_status === "refunded") return { ok: false, reason: "already_paid" };
  if (reservation.status !== "pending") return { ok: false, reason: "not_pending" };
  if (reservation.total_price === null || !Number.isFinite(reservation.total_price)) {
    return { ok: false, reason: "missing_amount" };
  }
  const amount = Math.round(reservation.total_price);
  if (amount < MIN_CHECKOUT_AMOUNT_JPY) return { ok: false, reason: "amount_too_small" };
  return { ok: true, amount };
}

/** 成功・キャンセルはどちらも予約詳細へ戻す（Stripe 側の遷移先）。 */
export function checkoutUrls(
  baseUrl: string,
  reservationId: string
): { successUrl: string; cancelUrl: string } {
  const base = baseUrl.replace(/\/+$/, "");
  const detail = `${base}/reservations/${reservationId}`;
  return {
    successUrl: `${detail}?payment=success`,
    cancelUrl: `${detail}?payment=cancelled`,
  };
}

/** Checkout の表示言語。Stripe が対応する 4 言語に寄せる。 */
export function stripeCheckoutLocale(
  locale: string | null | undefined
): "ja" | "en" | "de" | "fr" {
  const base = (locale ?? "ja").trim().toLowerCase().split(/[-_]/)[0];
  if (base === "en" || base === "de" || base === "fr") return base;
  return "ja";
}

/**
 * `expires_at` は作成から 30 分以上先である必要があるため 31 分にする。
 * 未払いの自動キャンセル（30 分）とほぼ同時に期限が切れる。
 */
export function checkoutExpiresAt(now: Date): number {
  return Math.floor(now.getTime() / 1000) + 31 * 60;
}

/** 予約の期間を説明文にする（Stripe の明細に出る）。 */
export function checkoutDescription(reservation: CheckoutReservation): string {
  const fmt = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  };
  return `${reservation.name} (${fmt(reservation.start_at)} - ${fmt(reservation.end_at)})`;
}

export type BuildCheckoutArgs = {
  reservation: CheckoutReservation;
  baseUrl: string;
  customerEmail?: string | null;
  locale?: string | null;
  now?: Date;
  /**
   * 支払い手段の構成（Stripe の `pmc_...`）。
   * 未指定ならダッシュボードの Payment methods 設定に従う。
   * 遅延決済（Konbini 等）は `checkout.session.async_payment_*` で拾うので、
   * ここを指定しなくても入金の取りこぼしは起きない。
   */
  paymentMethodConfiguration?: string | null;
};

/**
 * `stripe.checkout.sessions.create` に渡すパラメータ。
 * 金額は `reservations.total_price`（税込）をそのまま使い、Stripe の automatic tax は使わない。
 */
export function buildCheckoutSessionParams(
  args: BuildCheckoutArgs
): Stripe.Checkout.SessionCreateParams {
  const decision = canStartCheckout(args.reservation);
  if (!decision.ok) {
    throw new Error(`checkout_not_allowed:${decision.reason}`);
  }
  const { successUrl, cancelUrl } = checkoutUrls(args.baseUrl, args.reservation.id);
  const now = args.now ?? new Date();
  const metadata = { reservation_id: args.reservation.id };

  return {
    mode: "payment",
    // 支払い手段は Payment Method Configuration（指定があれば）かダッシュボード設定に従う。
    // 遅延決済は completed が payment_status!=paid で届くため、
    // webhook 側で `checkout.session.async_payment_succeeded/failed` も購読して拾う。
    ...(args.paymentMethodConfiguration
      ? { payment_method_configuration: args.paymentMethodConfiguration }
      : {}),
    client_reference_id: args.reservation.id,
    ...(args.customerEmail ? { customer_email: args.customerEmail } : {}),
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: PAYMENT_CURRENCY,
          unit_amount: decision.amount,
          product_data: {
            name: `RaceStreamPro ${args.reservation.name}`,
            description: checkoutDescription(args.reservation),
          },
        },
      },
    ],
    metadata,
    // payment_intent 系のイベントからも予約を引けるようにする
    payment_intent_data: {
      metadata,
      description: checkoutDescription(args.reservation),
    },
    success_url: successUrl,
    cancel_url: cancelUrl,
    expires_at: checkoutExpiresAt(now),
    locale: stripeCheckoutLocale(args.locale),
  };
}

/**
 * 既存セッションを使い回すか。
 * open で URL があるものだけ再利用し、期限切れ・完了済みは作り直す。
 */
export function shouldReuseCheckoutSession(
  session: { status?: string | null; url?: string | null } | null | undefined
): boolean {
  if (!session) return false;
  return session.status === "open" && typeof session.url === "string" && session.url.length > 0;
}
