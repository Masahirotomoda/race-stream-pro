/**
 * SRT 認証の時間窓（開始前・終了後の猶予分数）の解決。
 *
 * 環境変数の値は人が手で入れるため、`"15m"` のような単位付きや空文字、
 * 極端に大きい値が入り得る。Number() の結果が NaN のまま計算に使うと
 * 比較がすべて false になり、**全時間帯で接続できてしまう**（fail-open）。
 * ここでは値が数値として妥当なときだけ採用し、そうでなければ既定値に落とす。
 */

export const DEFAULT_ALLOW_BEFORE_MINUTES = 5;
export const DEFAULT_ALLOW_AFTER_MINUTES = 15;

/** 猶予として受け付ける上限（24時間）。これを超える値は設定ミスとみなす。 */
export const MAX_ALLOW_MINUTES = 24 * 60;

export type SrtAllowEnv = {
  SRT_ALLOW_BEFORE_MINUTES?: string | null;
  SRT_ALLOW_AFTER_MINUTES?: string | null;
  OBS_BLOCK_MARGIN_MINUTES?: string | null;
};

export type SrtAllowMinutes = {
  before: number;
  after: number;
};

/**
 * 環境変数の1つを分数として読む。
 * 空文字・非数値・負値・上限超えはすべて fallback。
 */
export function parseAllowMinutes(raw: string | null | undefined, fallback: number): number {
  const text = String(raw ?? "").trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value)) return fallback;
  if (value < 0 || value > MAX_ALLOW_MINUTES) return fallback;
  return value;
}

/**
 * 開始前・終了後の猶予分数を環境変数から解決する。
 * 終了後は `SRT_ALLOW_AFTER_MINUTES` → 旧名 `OBS_BLOCK_MARGIN_MINUTES` → 既定15分。
 */
export function resolveSrtAllowMinutes(env: SrtAllowEnv): SrtAllowMinutes {
  return {
    before: parseAllowMinutes(env.SRT_ALLOW_BEFORE_MINUTES, DEFAULT_ALLOW_BEFORE_MINUTES),
    after: parseAllowMinutes(
      env.SRT_ALLOW_AFTER_MINUTES ?? env.OBS_BLOCK_MARGIN_MINUTES,
      DEFAULT_ALLOW_AFTER_MINUTES
    ),
  };
}

export type SrtWindow = {
  start: number;
  end: number;
};

/** 予約の開始・終了（ISO文字列）と猶予から、接続を許す時間窓を作る。 */
export function srtWindow(startAt: string, endAt: string, allow: SrtAllowMinutes): SrtWindow {
  const start = new Date(startAt).getTime();
  const end = new Date(endAt).getTime();
  return {
    start: start - allow.before * 60_000,
    end: end + allow.after * 60_000,
  };
}

export type SrtWindowVerdict = "ok" | "too_early" | "expired" | "invalid_time";

/** 現在時刻が窓の内側かを判定する。時刻が壊れているときは fail-close（拒否）。 */
export function checkSrtWindow(startAt: string, endAt: string, allow: SrtAllowMinutes, now: number): SrtWindowVerdict {
  const window = srtWindow(startAt, endAt, allow);
  if (!Number.isFinite(window.start) || !Number.isFinite(window.end)) return "invalid_time";
  if (now < window.start) return "too_early";
  if (now > window.end) return "expired";
  return "ok";
}
