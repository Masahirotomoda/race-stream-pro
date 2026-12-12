/**
 * 料金計算の唯一の実装（純粋関数のみ）。
 *
 * 予約作成・更新の Route Handler（サーバー）と、新規・編集画面（クライアント）の
 * 両方から使う。DB / Next / Supabase に依存させないこと（クライアントから import する）。
 *
 * ルール: 15 分を 1 ブロックとし、端数は切り上げる（15 分未満の端数も 1 ブロック）。
 * 金額は税込で、`plans.price_per_15m` をそのまま使う（消費税の上乗せはしない）。
 */

export const PRICE_BLOCK_MINUTES = 15;

/** 金額計算に必要なプランの情報（`plans` テーブルのサブセット）。 */
export type PricingPlan = {
  price_per_15m: number | null | undefined;
};

function toTime(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

/** 15 分単価。プランが無い・不正なら null。 */
export function unitPrice(plan: PricingPlan | null | undefined): number | null {
  const value = plan?.price_per_15m;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

/** 分数を 15 分ブロック数に切り上げる（0 以下・不正は 0）。 */
export function blocksForMinutes(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.ceil(minutes / PRICE_BLOCK_MINUTES);
}

/** 期間の 15 分ブロック数（切り上げ）。期間が不正・0 以下なら 0。 */
export function billableBlocks(
  startAt: Date | string | null | undefined,
  endAt: Date | string | null | undefined
): number {
  const start = toTime(startAt);
  const end = toTime(endAt);
  if (start === null || end === null || end <= start) return 0;
  return blocksForMinutes((end - start) / (60 * 1000));
}

/**
 * 予約期間の料金（税込・円）。
 * 期間やプランが不正なときは 0 を返す（呼び出し側が入力検証する）。
 */
export function calcPrice(
  plan: PricingPlan | null | undefined,
  startAt: Date | string | null | undefined,
  endAt: Date | string | null | undefined
): number {
  const unit = unitPrice(plan);
  if (unit === null) return 0;
  const blocks = billableBlocks(startAt, endAt);
  if (blocks === 0) return 0;
  return Math.round(unit * blocks);
}

/**
 * 分数から料金を出す（利用時間を先に選ぶ新規予約画面のプレビュー用）。
 * `calcPrice` と同じ 15 分切り上げ。
 */
export function calcPriceForMinutes(
  plan: PricingPlan | null | undefined,
  minutes: number
): number {
  const unit = unitPrice(plan);
  if (unit === null) return 0;
  const blocks = blocksForMinutes(minutes);
  if (blocks === 0) return 0;
  return Math.round(unit * blocks);
}
