/**
 * 決済（Stripe）の設定。
 *
 * 方針:
 * - 既定は無効。`PAYMENTS_ENABLED=true` かつキーが揃っているときだけ有効にする。
 * - 未設定でも起動時に例外を投げない（既存の手動確定運用のまま動く）。
 * - 秘密鍵はサーバー側でのみ読む。クライアントには publishable key だけを渡す。
 */

/** Stripe の金額は最小通貨単位。JPY は 0 桁なので円そのまま。 */
export const PAYMENT_CURRENCY = "jpy";

/** 予約作成から未払いのまま自動キャンセルするまでの分数。 */
export const UNPAID_TTL_MINUTES = 30;

/** 利用者キャンセルで全額返金する締切（開始何時間前まで）。 */
export const REFUND_CUTOFF_HOURS = 24;

/** Stripe が受け付ける JPY の最低決済額。 */
export const MIN_CHECKOUT_AMOUNT_JPY = 50;

export type PaymentsEnv = {
  flag?: string | null;
  secretKey?: string | null;
  publishableKey?: string | null;
};

/**
 * 環境変数から決済機能の有効/無効を判定する（純粋関数）。
 * フラグが true でも鍵が欠けていれば無効。逆に鍵だけでも無効。
 */
export function resolvePaymentsEnabled(env: PaymentsEnv): boolean {
  const flag = (env.flag ?? "").trim().toLowerCase();
  const flagOn = flag === "true" || flag === "1" || flag === "yes";
  if (!flagOn) return false;
  const secret = (env.secretKey ?? "").trim();
  const publishable = (env.publishableKey ?? "").trim();
  return secret.length > 0 && publishable.length > 0;
}

/** 実行環境の設定で決済が有効か。SSR / Route Handler の両方から呼べる。 */
export function paymentsEnabled(): boolean {
  return resolvePaymentsEnabled({
    flag: process.env.PAYMENTS_ENABLED,
    secretKey: process.env.STRIPE_SECRET_KEY,
    publishableKey: process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
  });
}

/**
 * 未払い自動キャンセルの対象にする「予約作成時刻の下限」（ISO）。
 *
 * 決済を有効にした瞬間に、それ以前から手動運用で `pending` のまま残っている予約が
 * 一斉にキャンセルされるのを防ぐためのカットオーバー時刻。未設定なら下限なし（従来どおり）。
 * 不正な値は未設定として扱う（うっかり全件キャンセルより安全側）。
 */
export function unpaidSweepSince(): string | null {
  const raw = (process.env.UNPAID_SWEEP_SINCE ?? "").trim();
  if (!raw) return null;
  const time = new Date(raw).getTime();
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** webhook 署名検証用のシークレット。未設定なら webhook は 503 を返す。 */
export function stripeWebhookSecret(): string | null {
  const secret = (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  return secret.length > 0 ? secret : null;
}

/**
 * Checkout の success_url / cancel_url に使う公開 URL。
 * Cloud Run などで正しいドメインを渡すため、専用の変数を優先する。
 */
export function appBaseUrl(): string {
  const raw =
    process.env.PAYMENT_BASE_URL ??
    process.env.NEXT_PUBLIC_APP_URL ??
    process.env.NEXTAUTH_URL ??
    "http://localhost:3000";
  return raw.replace(/\/+$/, "");
}
