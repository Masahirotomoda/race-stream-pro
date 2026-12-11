/**
 * 予約詳細の「VM の状態」表示を決める純粋ロジック。
 *
 * 画面はここが返す kind / 数値だけを見て、文言は i18n 辞書から引く。
 * 「準備中は経過時間と待ち時間の目安」「失敗は利用者向けと管理者向けを分ける」
 * 「試行回数を出す」をここに集約し、分岐をユニットテストする。
 */
import { normalizeProvisionStatus } from "./provision-status";
import { normalizeJobStatus, isActiveJobStatus } from "./job-status";

/** 起動にかかる時間の目安（分）。実測ではなく案内用。 */
export const DEFAULT_PROVISION_ESTIMATE_MINUTES = 5;

/** cron の自動再試行の上限（job-status.ts の retryDecision と揃える）。 */
export const DEFAULT_MAX_PROVISION_ATTEMPTS = 3;

export type VmStatusKind =
  | "ready" // 払い出し済み（RDP 情報を出す）
  | "removed" // 削除済み
  | "finalizing" // 削除中
  | "preparing" // 起動待ち（ジョブ queued / provision_status queued）
  | "starting" // 起動中（ジョブ running / provision_status provisioning）
  | "retrying" // 失敗したが自動再試行が残っている
  | "failed" // 再試行の上限に達した
  | "not-assigned"; // まだ何も積まれていない

export type VmStatusInput = {
  provisionStatus: string | null | undefined;
  jobStatus: string | null | undefined;
  jobAttempts: number | null | undefined;
  /** 現在のジョブが積まれた時刻（ISO）。経過時間の基準。 */
  jobCreatedAt: string | null | undefined;
  /** 失敗理由。管理者にだけ渡す想定。 */
  jobError: string | null | undefined;
  isAdmin: boolean;
  hasRdp: boolean;
  now?: Date;
  estimateMinutes?: number;
  maxAttempts?: number;
};

export type VmStatusView = {
  kind: VmStatusKind;
  /** 経過分（基準時刻が無ければ null）。 */
  elapsedMinutes: number | null;
  /** あと何分で起動しそうか（案内用。過ぎていれば null）。 */
  estimatedRemainingMinutes: number | null;
  /** 目安そのもの（画面で「約 N 分」を出すとき用）。 */
  estimateMinutes: number;
  attempts: number;
  maxAttempts: number;
  /** 自動で状態が変わる想定か（15 秒ポーリングの注記を出す）。 */
  autoRefresh: boolean;
  /** 管理者にだけ出す失敗詳細。 */
  showAdminDetail: boolean;
  adminDetail: string | null;
};

function elapsedMinutesSince(iso: string | null | undefined, now: Date): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const diff = Math.floor((now.getTime() - t) / 60_000);
  return diff < 0 ? 0 : diff;
}

export function buildVmStatusView(input: VmStatusInput): VmStatusView {
  const now = input.now ?? new Date();
  const state = normalizeProvisionStatus(input.provisionStatus);
  const job = normalizeJobStatus(input.jobStatus);
  const estimateMinutes = input.estimateMinutes ?? DEFAULT_PROVISION_ESTIMATE_MINUTES;
  const maxAttempts = Math.max(1, input.maxAttempts ?? DEFAULT_MAX_PROVISION_ATTEMPTS);
  const attempts = Math.max(0, Math.floor(Number(input.jobAttempts ?? 0)) || 0);
  const elapsed = elapsedMinutesSince(input.jobCreatedAt, now);

  let kind: VmStatusKind;
  if (state === "provisioned" && input.hasRdp) {
    kind = "ready";
  } else if (state === "deprovisioned") {
    kind = "removed";
  } else if (state === "deprovisioning") {
    kind = "finalizing";
  } else if (job === "failed" || (state === "failed" && job !== "queued" && job !== "running")) {
    kind = attempts >= maxAttempts ? "failed" : "retrying";
  } else if (
    job === "queued" ||
    state === "queued"
  ) {
    kind = "preparing";
  } else if (
    job === "running" ||
    state === "provisioning"
  ) {
    kind = "starting";
  } else if (state === null && job === null) {
    kind = "not-assigned";
  } else if (state === "provisioned") {
    // 払い出し済みだが RDP 情報がまだ読めない: 起動中と同じ扱い
    kind = "starting";
  } else {
    kind = "not-assigned";
  }

  const inFlight = kind === "preparing" || kind === "starting";
  const estimatedRemainingMinutes =
    inFlight && elapsed !== null ? Math.max(0, estimateMinutes - elapsed) || null : null;

  const showAdminDetail = Boolean(input.isAdmin && input.jobError);

  return {
    kind,
    elapsedMinutes: kind === "ready" || kind === "removed" ? null : elapsed,
    estimatedRemainingMinutes,
    estimateMinutes,
    attempts,
    maxAttempts,
    autoRefresh: inFlight || kind === "retrying" || kind === "finalizing",
    showAdminDetail,
    adminDetail: showAdminDetail ? String(input.jobError) : null,
  };
}

/** 管理画面の「払い出しを再実行」を出してよいか（failed / 未着手のみ）。 */
export function canRetryProvision(input: {
  provisionStatus: string | null | undefined;
  activeJob: boolean;
}): boolean {
  const state = normalizeProvisionStatus(input.provisionStatus);
  if (input.activeJob) return false;
  if (state === "deprovisioning") return false;
  return state !== "provisioned";
}

/** 「VM を今すぐ削除」を出してよいか。 */
export function canDeleteVm(input: {
  provisionStatus: string | null | undefined;
  activeJob: boolean;
}): boolean {
  const state = normalizeProvisionStatus(input.provisionStatus);
  if (input.activeJob) return false;
  if (state === null || state === "deprovisioned" || state === "deprovisioning") return false;
  return true;
}

/** ジョブが実行中か（画面の二重実行防止表示に使う）。 */
export function hasActiveJob(statuses: Array<string | null | undefined>): boolean {
  return statuses.some((s) => isActiveJobStatus(normalizeJobStatus(s)));
}
