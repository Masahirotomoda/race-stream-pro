/**
 * provisioning_jobs.status の語彙と遷移。
 *
 * 正: `queued` / `running` / `succeeded` / `failed`
 * 旧DBに残りうる値: `pending` / `error`
 */

export const JOB_STATUSES = ["queued", "running", "succeeded", "failed"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_ACTIONS = ["provision", "deprovision"] as const;
export type JobAction = (typeof JOB_ACTIONS)[number];

const TRANSITIONS: Record<JobStatus, readonly JobStatus[]> = {
  queued: ["running", "failed"],
  running: ["succeeded", "failed", "queued"], // queued はロック失効時の戻し
  failed: ["queued"], // 運営による再投入 / 自動リトライ
  succeeded: [],
};

export function isJobStatus(value: unknown): value is JobStatus {
  return typeof value === "string" && (JOB_STATUSES as readonly string[]).includes(value);
}

export function isJobAction(value: unknown): value is JobAction {
  return typeof value === "string" && (JOB_ACTIONS as readonly string[]).includes(value);
}

/** 旧語彙を正しい語彙へ寄せる。未知の値は null。 */
export function normalizeJobStatus(value: unknown): JobStatus | null {
  if (isJobStatus(value)) return value;
  if (value === "pending") return "queued";
  if (value === "error") return "failed";
  return null;
}

export function canTransitionJob(from: JobStatus, to: JobStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** 遷移できなければ例外（実装の取り違えを早期に落とす）。 */
export function assertJobTransition(from: JobStatus, to: JobStatus): void {
  if (!canTransitionJob(from, to)) {
    throw new Error(`invalid job status transition: ${from} -> ${to}`);
  }
}

/** 実行待ち・実行中のジョブ（= 二重投入を防ぐ対象）。 */
export function isActiveJobStatus(value: unknown): boolean {
  return value === "queued" || value === "running";
}

export function isTerminalJobStatus(value: unknown): boolean {
  return value === "succeeded" || value === "failed";
}

export type RetryDecision = "succeeded" | "requeue" | "failed";

/** 実行失敗時の扱い。上限までは再投入し、上限で failed に落とす。 */
export function retryDecision(attempts: number, maxAttempts = 3): RetryDecision {
  if (attempts >= maxAttempts) return "failed";
  return "requeue";
}

export type JobRowLike = {
  id: string;
  status: string;
  locked_at?: string | null;
  attempts?: number | null;
};

/**
 * ロックが失効した running ジョブ（プロセス断で止まったもの）を返す。
 * まだ若い running は他インスタンスが処理中なので触らない。
 */
export function selectStaleRunningJobs<T extends JobRowLike>(
  jobs: T[],
  now: Date,
  staleMs: number
): T[] {
  return jobs.filter((job) => {
    if (job.status !== "running") return false;
    if (!job.locked_at) return true;
    const lockedAt = Date.parse(job.locked_at);
    if (Number.isNaN(lockedAt)) return true;
    return now.getTime() - lockedAt >= staleMs;
  });
}
