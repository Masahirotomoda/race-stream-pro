/**
 * プラン判定。
 *
 * 実際のプランキーは `srt_obs` / `srt_only`。`windows_obs` は
 * reservation_resources のリソース種別（kind）の名前であり、
 * プランキーではない。旧実装が取り違えていたため、ここで一元化する。
 */

/** Windows OBS VM を伴うプラン。 */
export const VM_PLAN_KEY = "srt_obs" as const;

/** 旧データとの互換のために読み取り側でのみ許容するプランキー。 */
export const LEGACY_VM_PLAN_KEY = "windows_obs" as const;

export const VM_PLAN_KEYS = [VM_PLAN_KEY, LEGACY_VM_PLAN_KEY] as const;

/** reservation_resources.kind のうち VM を表す値。 */
export const VM_RESOURCE_KIND = "windows_obs" as const;

/** 予約が VM を伴うプランか。 */
export function isVmPlanKey(planKey: string | null | undefined): boolean {
  return planKey === VM_PLAN_KEY || planKey === LEGACY_VM_PLAN_KEY;
}

/** Supabase の `.in("plan_key", ...)` 用。 */
export function vmPlanKeysForQuery(): string[] {
  return [...VM_PLAN_KEYS];
}
