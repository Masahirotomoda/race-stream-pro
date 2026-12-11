/**
 * 管理画面の運用操作（払い出しの再実行 / VM の即時削除）の判断ロジック。
 *
 * 二重実行は 2 段で防ぐ:
 *   1. ここで「実行中ジョブがある」「直前に積んだばかり」を弾く（クールダウン）
 *   2. DB の部分一意インデックス uq_provisioning_jobs_active が最後の砦
 *      （reservation_id, action）where status in ('queued','running')
 *
 * ここは DB を触らない。判断だけをテストする。
 */
import { isVmPlanKey } from "./plan";
import { normalizeProvisionStatus } from "./provision-status";
import { isActiveJobStatus, normalizeJobStatus } from "./job-status";

/** 同じ操作を続けて押したときのクールダウン（秒）。 */
export const DEFAULT_MANUAL_ACTION_COOLDOWN_SECONDS = 30;

export type AdminActionKind = "retry-provision" | "deprovision";

export type AdminJobRow = {
  id: string;
  action: string;
  status: string;
  attempts?: number | null;
  created_at?: string | null;
  last_error?: string | null;
};

export type AdminActionSkipReason =
  | "not_found"
  | "not_vm_plan"
  | "already_active"
  | "already_done"
  | "cooldown"
  | "nothing_to_remove"
  | "already_removed"
  | "deprovisioning";

export type AdminActionPlan =
  | {
      kind: "requeue";
      action: "provision" | "deprovision";
      /** 既存ジョブを queued に戻す場合その id。新規なら null。 */
      jobId: string | null;
      resetAttempts: boolean;
      nextProvisionStatus: "queued" | "deprovisioning";
    }
  | {
      kind: "skip";
      reason: AdminActionSkipReason;
      jobId: string | null;
      provisionStatus: string | null;
    };

export type AdminActionInput = {
  action: AdminActionKind;
  reservation: { id: string; plan_key: string; provision_status: string | null } | null;
  /** その予約のジョブ（順不同）。 */
  jobs: AdminJobRow[];
  now?: Date;
  cooldownSeconds?: number;
};

function timeOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

function sortNewestFirst(jobs: AdminJobRow[]): AdminJobRow[] {
  return [...jobs].sort((a, b) => {
    const ta = timeOf(a.created_at) ?? 0;
    const tb = timeOf(b.created_at) ?? 0;
    return tb - ta;
  });
}

function skip(
  reason: AdminActionSkipReason,
  provisionStatus: string | null,
  jobId: string | null = null
): AdminActionPlan {
  return { kind: "skip", reason, jobId, provisionStatus };
}

export function planAdminAction(input: AdminActionInput): AdminActionPlan {
  const { reservation } = input;
  if (!reservation) return skip("not_found", null);
  if (!isVmPlanKey(reservation.plan_key)) {
    return skip("not_vm_plan", normalizeProvisionStatus(reservation.provision_status));
  }

  const now = input.now ?? new Date();
  const cooldownMs =
    Math.max(0, input.cooldownSeconds ?? DEFAULT_MANUAL_ACTION_COOLDOWN_SECONDS) * 1000;
  const state = normalizeProvisionStatus(reservation.provision_status);
  const targetAction = input.action === "retry-provision" ? "provision" : "deprovision";
  const related = sortNewestFirst(input.jobs.filter((j) => j.action === targetAction));
  const active = related.find((j) => isActiveJobStatus(normalizeJobStatus(j.status)));

  if (input.action === "retry-provision") {
    if (state === "deprovisioning") return skip("deprovisioning", state, active?.id ?? null);
    if (active) return skip("already_active", state, active.id);

    const latest = related[0] ?? null;
    // すでに VM がある予約に再払い出しすると二重に VM ができてしまう
    if (state === "provisioned") {
      return skip("already_done", state, latest?.id ?? null);
    }

    const latestAt = timeOf(latest?.created_at);
    if (latestAt !== null && now.getTime() - latestAt < cooldownMs) {
      return skip("cooldown", state, latest?.id ?? null);
    }

    const reuse = latest && normalizeJobStatus(latest.status) === "failed" ? latest : null;
    return {
      kind: "requeue",
      action: "provision",
      jobId: reuse?.id ?? null,
      resetAttempts: true,
      nextProvisionStatus: "queued",
    };
  }

  // 手動削除
  if (state === null) return skip("nothing_to_remove", state);
  if (state === "deprovisioned") return skip("already_removed", state);
  if (state === "deprovisioning") return skip("already_active", state, active?.id ?? null);
  if (active) return skip("already_active", state, active.id);

  const latest = related[0] ?? null;
  const latestAt = timeOf(latest?.created_at);
  if (latestAt !== null && now.getTime() - latestAt < cooldownMs) {
    return skip("cooldown", state, latest?.id ?? null);
  }

  const reuse = latest && normalizeJobStatus(latest.status) === "failed" ? latest : null;
  return {
    kind: "requeue",
    action: "deprovision",
    jobId: reuse?.id ?? null,
    resetAttempts: true,
    nextProvisionStatus: "deprovisioning",
  };
}
