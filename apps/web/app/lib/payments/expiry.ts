import { UNPAID_TTL_MINUTES } from "./config";

export { UNPAID_TTL_MINUTES };

export type UnpaidCandidate = {
  id: string;
  status: string;
  payment_status: string | null;
  created_at: string;
  stripe_checkout_session_id?: string | null;
};

/** 未払いとして自動キャンセルしてよい支払い状態。`failed` も未入金なので枠を手放させる。 */
export const UNPAID_LIKE_STATUSES = ["unpaid", "failed"] as const;

function isUnpaidLike(paymentStatus: string | null | undefined): boolean {
  const value = paymentStatus ?? "unpaid";
  return (UNPAID_LIKE_STATUSES as readonly string[]).includes(value);
}

/**
 * 未払いのまま一定時間たった予約か（純粋関数）。
 *
 * 管理者が手動で確定した予約（status=confirmed）は対象外。
 * 決済が無効な環境で作られた予約も status=pending のまま残りうるため、
 * 自動キャンセルは「決済が有効な環境でのみ」呼び出す。
 *
 * `failed`（カード決済が失敗したまま）も未入金として対象にする。30 分は作成時刻から数える。
 */
export function isUnpaidExpired(
  row: Pick<UnpaidCandidate, "status" | "payment_status" | "created_at">,
  now: Date,
  ttlMinutes: number = UNPAID_TTL_MINUTES
): boolean {
  if (row.status !== "pending") return false;
  if (!isUnpaidLike(row.payment_status)) return false;
  const created = new Date(row.created_at).getTime();
  if (!Number.isFinite(created)) return false;
  const cutoff = now.getTime() - ttlMinutes * 60 * 1000;
  return created <= cutoff;
}

/** 期限切れの未払い予約を抽出する（cron の 1 回分）。 */
export function selectUnpaidExpired<T extends UnpaidCandidate>(
  rows: readonly T[],
  now: Date,
  ttlMinutes: number = UNPAID_TTL_MINUTES
): T[] {
  return rows.filter((row) => isUnpaidExpired(row, now, ttlMinutes));
}

/**
 * 支払い済み・決済完了済みの Checkout Session か（純粋関数）。
 * cron の自動キャンセル前にセッションを確認し、ここが true ならキャンセルしない。
 */
export function sessionBlocksAutoCancel(
  session: { status?: string | null; payment_status?: string | null } | null | undefined
): boolean {
  if (!session) return false;
  return session.status === "complete" || session.payment_status === "paid";
}
