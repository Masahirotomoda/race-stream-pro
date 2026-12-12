import Stripe from "stripe";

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

/** テスト用: キャッシュを捨てる。 */
export function resetStripeForTests(): void {
  cached = null;
}
