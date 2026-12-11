/**
 * MediaMTX の SRT 認証で「このパスは誰のものか」を引く部分。
 *
 * 以前は reservation_resources を全件走査して items[] を総当たりしていた。
 * いまはパス名から直接引く:
 *   1. `srt_paths`（path が主キー）を 1 行だけ引く
 *   2. 旧形式で索引に載っていないものは、パスに埋まっている予約IDから
 *      その予約の srt リソース 1 行だけを引く
 * DB に触る処理は SrtLookupPort として外に出し、判断は純粋関数でテストする。
 */
import { timingSafeEqual } from "node:crypto";
import { planSrtAuthLookup } from "./path";
import { findSrtCameraByPath, type SrtCameraView } from "./resource";

export type SrtPathIndexRow = {
  reservation_id: string;
  camera_index: number;
};

export type SrtLookupPort = {
  /** `srt_paths` を path で 1 行引く（無ければ null）。 */
  findByPath(path: string): Promise<SrtPathIndexRow | null>;
  /** `reservation_resources`（kind = srt）を予約IDで 1 行引く（無ければ null）。 */
  findSrtResource(reservationId: string): Promise<unknown | null>;
};

export type SrtAuthFailure =
  | "invalid_path"
  | "not_found"
  | "bad_passphrase"
  | "lookup_error";

export type SrtAuthResolution =
  | { ok: true; reservationId: string; cameraIndex: number; viaIndex: boolean }
  | { ok: false; code: SrtAuthFailure };

/** 定数時間でパスフレーズを比較する（長さが違うときだけ即 false）。 */
export function safeCompare(a: string, b: string): boolean {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function verify(cam: SrtCameraView | null, token: string): boolean {
  return Boolean(cam && cam.passphrase && safeCompare(cam.passphrase, token));
}

/**
 * パス + トークンから予約を特定する。
 * 見つからない場合とパスフレーズ違いは区別して返す（呼び出し側のログ用。
 * 外部への応答はどちらも 401）。
 */
export async function resolveSrtAuth(
  rawPath: string,
  token: string,
  port: SrtLookupPort
): Promise<SrtAuthResolution> {
  const plan = planSrtAuthLookup(rawPath);
  if (!plan.path) return { ok: false, code: "invalid_path" };
  if (!plan.tryIndex && !plan.legacyReservationId) {
    return { ok: false, code: "invalid_path" };
  }
  if (!token) return { ok: false, code: "bad_passphrase" };

  try {
    // 1) 索引引き（新形式・バックフィル済みの旧形式ともここで当たる）
    if (plan.tryIndex) {
      const row = await port.findByPath(plan.path);
      if (row?.reservation_id) {
        const data = await port.findSrtResource(row.reservation_id);
        const cam = findSrtCameraByPath(data, plan.path);
        if (!verify(cam, token)) return { ok: false, code: "bad_passphrase" };
        return {
          ok: true,
          reservationId: row.reservation_id,
          cameraIndex: row.camera_index,
          viaIndex: true,
        };
      }
    }

    // 2) 旧形式の互換: パスに予約IDが埋まっているので、その予約だけを見る
    if (plan.legacyReservationId) {
      const data = await port.findSrtResource(plan.legacyReservationId);
      const cam = findSrtCameraByPath(data, plan.path);
      if (!cam) return { ok: false, code: "not_found" };
      if (!verify(cam, token)) return { ok: false, code: "bad_passphrase" };
      return {
        ok: true,
        reservationId: plan.legacyReservationId,
        cameraIndex: cam.cameraIndex,
        viaIndex: false,
      };
    }

    return { ok: false, code: "not_found" };
  } catch (e) {
    console.error("[srt-auth] lookup failed", e);
    return { ok: false, code: "lookup_error" };
  }
}
