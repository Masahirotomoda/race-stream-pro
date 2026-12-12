import { UNPAID_TTL_MINUTES } from "./config";

export { UNPAID_TTL_MINUTES };

export type UnpaidCandidate = {
  id: string;
  status: string;
  payment_status: string | null;
  created_at: string;
  stripe_checkout_session_id?: string | null;
};

/**
 * 未払いのまま一定時間たった予約か（純粋関数）。
 *
 * 管理者が手動で確定した予約（status=confirmed）は対象外。
 * 決済が無効な環境で作られた予約も status=pending のまま残りうるため、
 * 自動キャンセルは「決済が有効な環境でのみ」呼び出す。
 */
export function isUnpaidExpired(
  row: Pick<UnpaidCandidate, "status" | "payment_status" | "created_at">,
  now: Date,
  ttlMinutes: number = UNPAID_TTL_MINUTES
): boolean {
  if (row.status !== "pending") return false;
  const paymentStatus = row.payment_status ?? "unpaid";
  if (paymentStatus !== "unpaid") return false;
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
