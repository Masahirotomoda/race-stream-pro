/**
 * SRT パス名（MediaMTX の path）の生成・解析。
 *
 * 新形式: `cam{n}-{予約ID先頭8桁}`  例 `cam1-8f3a2b1c`
 * 旧形式: `resv_{予約ID}_{n}`        例 `resv_8f3a2b1c-....-....-....-............_1`
 *         （Phase 0 以前の worker が発行していた。一定期間は認証だけ通す）
 *
 * ここは純粋関数だけを置く（DB / crypto / Next に依存しない）。
 */

/** 新形式のパス。cameraNo は 1〜999、予約ID先頭8桁は 16 進小文字。 */
export const SRT_PATH_PATTERN = /^cam([1-9]\d{0,2})-([0-9a-f]{8})$/;

/** 旧形式のパス。予約IDは UUID（ハイフン有無どちらも許容）。 */
export const LEGACY_SRT_PATH_PATTERN =
  /^resv_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})_([1-9]\d{0,2})$/i;

/** 予約IDからパスに使う 8 桁を取り出す（ハイフンを除いた先頭 8 桁）。 */
export function shortReservationId(reservationId: string): string {
  return String(reservationId ?? "")
    .replace(/-/g, "")
    .slice(0, 8)
    .toLowerCase();
}

/**
 * 新形式のパス名を作る。
 * 予約IDが 8 桁に満たないなど、パスに使えない値なら例外にする
 * （黙って別名を発行すると認証と一致しなくなるため）。
 */
export function buildSrtPath(cameraNo: number, reservationId: string): string {
  if (!Number.isInteger(cameraNo) || cameraNo < 1 || cameraNo > 999) {
    throw new Error(`invalid camera number: ${cameraNo}`);
  }
  const shortId = shortReservationId(reservationId);
  if (!/^[0-9a-f]{8}$/.test(shortId)) {
    throw new Error(`invalid reservation id for srt path: ${reservationId}`);
  }
  return `cam${cameraNo}-${shortId}`;
}

export type ParsedSrtPath = { cameraNo: number; shortId: string };

/** 新形式のパスを解析する。新形式でなければ null。 */
export function parseSrtPath(path: string): ParsedSrtPath | null {
  const m = SRT_PATH_PATTERN.exec(String(path ?? "").trim());
  if (!m) return null;
  return { cameraNo: Number(m[1]), shortId: m[2] };
}

export type ParsedLegacySrtPath = { reservationId: string; cameraNo: number };

/**
 * 旧形式 `resv_{予約ID}_{n}` を解析する。旧形式でなければ null。
 * 予約IDが 32 桁ハイフン無しのときは UUID 形式に直して返す
 * （`reservations.id` は uuid 型なので、そのままでは比較できない）。
 */
export function parseLegacySrtPath(path: string): ParsedLegacySrtPath | null {
  const m = LEGACY_SRT_PATH_PATTERN.exec(String(path ?? "").trim());
  if (!m) return null;
  const raw = m[1].toLowerCase();
  const reservationId =
    raw.length === 32
      ? `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`
      : raw;
  return { reservationId, cameraNo: Number(m[2]) };
}

/** 新形式・旧形式のどちらかとして解釈できるパスか。 */
export function isKnownSrtPath(path: string): boolean {
  return parseSrtPath(path) !== null || parseLegacySrtPath(path) !== null;
}

export type SrtAuthLookupPlan = {
  /** 前後の空白を落としたパス。空文字なら不正。 */
  path: string;
  /** 新形式として索引（srt_paths）を引くか。 */
  tryIndex: boolean;
  /** 索引で引けなかったときに、旧形式として予約IDから辿るか。 */
  legacyReservationId: string | null;
};

/**
 * 認証時にどの引き方をするかを決める（DB を触らない）。
 * - 新形式: path の索引引きのみ
 * - 旧形式: まず索引（バックフィル済みなら載っている）、無ければ予約IDから辿る
 * - どちらでもない: tryIndex=false（すぐ 401）
 */
export function planSrtAuthLookup(rawPath: string): SrtAuthLookupPlan {
  const path = String(rawPath ?? "").trim();
  if (!path) return { path: "", tryIndex: false, legacyReservationId: null };

  if (parseSrtPath(path)) {
    return { path, tryIndex: true, legacyReservationId: null };
  }
  const legacy = parseLegacySrtPath(path);
  if (legacy) {
    return { path, tryIndex: true, legacyReservationId: legacy.reservationId };
  }
  return { path, tryIndex: false, legacyReservationId: null };
}

/**
 * MediaMTX の SRT streamid は `publish:{path}:rsp:{passphrase}` の形で届く。
 * body.path が空のときのフォールバックとして、streamid からパス部だけ取り出す。
 */
export function normalizeStreamPath(raw: string): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  const parts = value.split(":");
  if (parts[0] === "publish" || parts[0] === "read" || parts[0] === "playback") {
    return parts[1] ?? "";
  }
  return value;
}
