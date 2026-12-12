import Stripe from "stripe";
import { sessionBlocksAutoCancel } from "./expiry";

/**
 * Stripe クライアントの遅延生成。
 *
 * - 鍵が無い環境（ローカル・決済オフ）では `null` を返し、呼び出し側が機能を無効化する。
 * - import 時点では何もしない（起動時エラーにしない）。
 * - Cloud Run のコールドスタートで作り直さないようモジュール内で使い回す。
 */
let cached: Stripe | null = null;

export function getStripe(): Stripe | null {
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  if (!key) return null;
  if (!cached) {
    cached = new Stripe(key, {
      maxNetworkRetries: 2,
      appInfo: { name: "race-stream-pro", version: "phase3" },
    });
  }
  return cached;
}

/**
 * Checkout Session を期限切れにする（ベストエフォート）。
 * すでに complete / expired のセッションは Stripe 側で失敗するので握りつぶす。
 */
export async function expireCheckoutSession(sessionId?: string | null): Promise<void> {
  if (!sessionId) return;
  const stripe = getStripe();
  if (!stripe) return;
  try {
    await stripe.checkout.sessions.expire(sessionId);
  } catch {
    // 決済済み・期限切れ済みのセッションは失効できない。支払い済みなら webhook が拾う。
  }
}

/**
 * セッションが支払い済み／完了済みか。自動キャンセルの直前に確認する。
 *
 * - `true`  : 支払い済み・完了済み → キャンセルしない
 * - `false` : 未払い、または Stripe 側に存在しない（期限切れ） → キャンセルしてよい
 * - `null`  : 確認できなかった（ネットワーク等） → キャンセルせず次回に回す
 */
export async function isCheckoutSessionPaid(
  sessionId?: string | null
): Promise<boolean | null> {
  if (!sessionId) return false;
  const stripe = getStripe();
  if (!stripe) return null;
  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    return sessionBlocksAutoCancel(session);
  } catch (e) {
    const code = (e as { code?: string } | null)?.code;
    if (code === "resource_missing") return false;
    console.warn(
      "[payments] checkout session lookup failed; skipping auto-cancel:",
      sessionId,
      e instanceof Error ? e.message : e
    );
    return null;
  }
}

/** テスト用: キャッシュを捨てる。 */
export function resetStripeForTests(): void {
  cached = null;
}
