/**
 * 予約が「終了済み」かどうかの判定。
 *
 * 一覧では終了済みをグレーアウトして、これからの予約と見分けられるようにする。
 * キャンセル済みも「もう動かない予約」として同じ扱いにする。
 */
export type ReservationLifecycle = {
  end_at: string | null | undefined;
  status?: string | null;
};

export function isReservationEnded(
  reservation: ReservationLifecycle,
  now: Date = new Date()
): boolean {
  if (reservation.status === "cancelled") return true;
  if (!reservation.end_at) return false;
  const end = new Date(reservation.end_at).getTime();
  if (!Number.isFinite(end)) return false;
  return end < now.getTime();
}
