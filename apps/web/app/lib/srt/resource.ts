/**
 * `reservation_resources`（kind = "srt"）の data を組み立てる／読み解く。
 *
 * 保存形式（現行）:
 * {
 *   issued_at, max_ids, host, port, camera_count,
 *   items: [{ camera_index, streamid, passphrase, srt_url }]
 * }
 *
 * 読み取りは旧形式（items が無く streamid / stream_key だけ）も許容する。
 * 古い予約を壊さないため、書き込み時は必ず items[] 形式にする。
 */
import { buildSrtPath } from "./path";

export type SrtCameraItem = {
  camera_index: number;
  /** MediaMTX のパス名 = `cam{n}-{予約ID先頭8桁}` */
  streamid: string;
  passphrase: string;
  srt_url: string;
};

export type SrtResourceData = {
  issued_at?: string;
  max_ids?: number;
  host?: string;
  port?: number;
  camera_count?: number;
  items?: SrtCameraItem[];
  /** 旧形式（1 カメラ時代） */
  stream_key?: string;
  streamid?: string;
  passphrase?: string;
};

export type SrtCameraView = {
  cameraIndex: number;
  /** MediaMTX のパス名 */
  path: string;
  passphrase: string;
};

export function buildSrtUrl(args: {
  host: string;
  port: number;
  streamid: string;
  passphrase: string;
}): string {
  const q = new URLSearchParams({
    streamid: args.streamid,
    passphrase: args.passphrase,
    mode: "caller",
  });
  return `srt://${args.host}:${args.port}?${q.toString()}`;
}

/** 予約 1 件分の SRT リソース data を作る。 */
export function buildSrtResource(args: {
  reservationId: string;
  cameraCount: number;
  maxIds: number;
  host: string;
  port: number;
  makePassphrase: () => string;
  now?: Date;
}): SrtResourceData {
  const cameraCount = Math.max(1, Math.floor(args.cameraCount));
  const items: SrtCameraItem[] = Array.from({ length: cameraCount }, (_, i) => {
    const cameraNo = i + 1;
    const streamid = buildSrtPath(cameraNo, args.reservationId);
    const passphrase = args.makePassphrase();
    return {
      camera_index: cameraNo,
      streamid,
      passphrase,
      srt_url: buildSrtUrl({ host: args.host, port: args.port, streamid, passphrase }),
    };
  });

  return {
    issued_at: (args.now ?? new Date()).toISOString(),
    max_ids: Math.max(1, args.maxIds),
    host: args.host,
    port: args.port,
    camera_count: cameraCount,
    items,
  };
}

/** data からカメラ一覧を取り出す（旧形式も 1 カメラとして解釈する）。 */
export function extractSrtCameras(data: unknown): SrtCameraView[] {
  if (!data || typeof data !== "object") return [];
  const d = data as SrtResourceData;

  if (Array.isArray(d.items) && d.items.length > 0) {
    return d.items
      .filter((item): item is SrtCameraItem => Boolean(item && typeof item.streamid === "string"))
      .map((item, i) => ({
        cameraIndex: Number.isFinite(item.camera_index) ? item.camera_index : i + 1,
        path: item.streamid,
        passphrase: typeof item.passphrase === "string" ? item.passphrase : "",
      }));
  }

  const legacyPath = typeof d.stream_key === "string" ? d.stream_key : d.streamid;
  if (typeof legacyPath === "string" && legacyPath) {
    return [
      {
        cameraIndex: 1,
        path: legacyPath,
        passphrase: typeof d.passphrase === "string" ? d.passphrase : "",
      },
    ];
  }
  return [];
}

/** data から指定パスのカメラを探す（旧形式の互換認証で使う）。 */
export function findSrtCameraByPath(data: unknown, path: string): SrtCameraView | null {
  const target = String(path ?? "").trim();
  if (!target) return null;
  return extractSrtCameras(data).find((cam) => cam.path === target) ?? null;
}

/** data から索引（srt_paths）に載せる行を作る。 */
export function srtPathRows(
  reservationId: string,
  data: unknown
): Array<{ path: string; reservation_id: string; camera_index: number }> {
  return extractSrtCameras(data)
    .filter((cam) => Boolean(cam.path))
    .map((cam) => ({
      path: cam.path,
      reservation_id: reservationId,
      camera_index: cam.cameraIndex,
    }));
}
