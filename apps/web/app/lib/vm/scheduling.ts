import { isVmPlanKey } from "./plan";
import {
  normalizeProvisionStatus,
  ownsVmResources,
  shouldSkipProvisionEnqueue,
} from "./provision-status";

/**
 * 払い出し / 削除の「いつ・どれを」を決める純粋ロジック。
 * DB にも GCP にも触らない。cron と reconcile がここを呼ぶ。
 */

export type ReservationForVm = {
  id: string;
  status: string; // pending / confirmed / cancelled
  plan_key: string;
  end_at: string; // ISO
  provision_status?: string | null;
  /** 予約に紐づく GCE インスタンス名（旧データの取りこぼし防止に使う） */
  gcp_instance_name?: string | null;
};

/** 予約終了後、VM を残す猶予（分）。SRT の終了後許可 (15 分) に合わせる。 */
export const DEFAULT_DEPROVISION_GRACE_MINUTES = 15;

/** 突合で消してよいリソースの最低経過時間（分）。作成中の競合を避ける。 */
export const DEFAULT_ORPHAN_MIN_AGE_MINUTES = 120;

const RESOURCE_PREFIXES = ["obs-rental-"] as const;

export type ResourceNames = {
  vmName: string;
  diskName: string;
  snapshotName: string;
};

/** vm-control の resourceNames() と同一の規則。片方だけ変えないこと。 */
export function resourceNamesFor(reservationId: string): ResourceNames {
  const short = String(reservationId).replace(/-/g, "").slice(0, 8).toLowerCase();
  return {
    vmName: `obs-rental-${short}`,
    diskName: `obs-rental-disk-${short}`,
    snapshotName: `obs-rental-snap-${short}`,
  };
}

export function isRentalResourceName(name: string | null | undefined): boolean {
  if (!name) return false;
  return RESOURCE_PREFIXES.some((p) => name.startsWith(p));
}

function toTime(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/**
 * 予約確定時に provision ジョブを積むべきか。
 * - VM プラン（srt_obs）
 * - まだ confirmed
 * - 終了前
 * - すでに queued 以降に進んでいない
 */
export function shouldEnqueueProvision(
  reservation: ReservationForVm,
  now: Date
): boolean {
  if (!isVmPlanKey(reservation.plan_key)) return false;
  if (reservation.status !== "confirmed") return false;
  const end = toTime(reservation.end_at);
  if (end === null || end <= now.getTime()) return false;
  return !shouldSkipProvisionEnqueue(reservation.provision_status);
}

export type DeprovisionReason = "ended" | "cancelled";

/**
 * 予約終了時刻を過ぎた / キャンセルされた VM 予約か。
 * 実削除はここが true になった予約について deprovision ジョブを積んで行う。
 */
export function deprovisionReason(
  reservation: ReservationForVm,
  now: Date,
  graceMinutes: number = DEFAULT_DEPROVISION_GRACE_MINUTES
): DeprovisionReason | null {
  if (!isVmPlanKey(reservation.plan_key)) return null;
  const state = normalizeProvisionStatus(reservation.provision_status);

  if (reservation.status === "cancelled") {
    // VM が存在しうる / 作成途中 / 作成に失敗して残骸がありうる状態
    if (
      state === "queued" ||
      state === "provisioning" ||
      state === "provisioned" ||
      state === "failed"
    ) {
      return "cancelled";
    }
    return null;
  }

  if (reservation.status !== "confirmed") return null;
  if (state !== "provisioned") return null;
  const end = toTime(reservation.end_at);
  if (end === null) return null;
  if (end + graceMinutes * 60_000 > now.getTime()) return null;
  return "ended";
}

export function selectDeprovisionDue(
  reservations: ReservationForVm[],
  now: Date,
  graceMinutes: number = DEFAULT_DEPROVISION_GRACE_MINUTES
): Array<{ reservation: ReservationForVm; reason: DeprovisionReason }> {
  const out: Array<{ reservation: ReservationForVm; reason: DeprovisionReason }> = [];
  for (const r of reservations) {
    const reason = deprovisionReason(r, now, graceMinutes);
    if (reason) out.push({ reservation: r, reason });
  }
  return out;
}

/**
 * いま存在してよいリソース名の集合。
 * 「confirmed かつ VM を持つ状態で、終了猶予も過ぎていない」予約だけ。
 */
export function expectedActiveResourceNames(
  reservations: ReservationForVm[],
  now: Date,
  graceMinutes: number = DEFAULT_DEPROVISION_GRACE_MINUTES
): Set<string> {
  const names = new Set<string>();
  for (const r of reservations) {
    if (!isVmPlanKey(r.plan_key)) continue;
    if (r.status !== "confirmed") continue;
    const hasKnownVm = ownsVmResources(r.provision_status) || Boolean(r.gcp_instance_name);
    if (!hasKnownVm) continue;
    const end = toTime(r.end_at);
    if (end === null) continue;
    if (end + graceMinutes * 60_000 <= now.getTime()) continue;

    const { vmName, diskName, snapshotName } = resourceNamesFor(r.id);
    names.add(vmName);
    names.add(diskName);
    names.add(snapshotName);
  }
  return names;
}

export type GceResource = {
  name: string;
  creationTimestamp?: string | null;
};

export type RentalResources = {
  vms: GceResource[];
  disks: GceResource[];
  snapshots: GceResource[];
};

export type OrphanPlan = {
  vms: string[];
  disks: string[];
  snapshots: string[];
};

function isOldEnough(
  resource: GceResource,
  now: Date,
  minAgeMinutes: number
): boolean {
  const created = toTime(resource.creationTimestamp ?? null);
  // 作成時刻が読めないものは消さない（安全側）
  if (created === null) return false;
  return now.getTime() - created >= minAgeMinutes * 60_000;
}

function pickOrphans(
  resources: GceResource[],
  expected: Set<string>,
  now: Date,
  minAgeMinutes: number
): string[] {
  return resources
    .filter((r) => r?.name)
    .filter((r) => isRentalResourceName(r.name))
    .filter((r) => !expected.has(r.name))
    .filter((r) => isOldEnough(r, now, minAgeMinutes))
    .map((r) => r.name);
}

/**
 * 予約に対応しない `source=rsp-rental` リソースを抽出する。
 * 対象は obs-rental- で始まるものだけ。作成から minAge 未満は残す。
 */
export function findOrphanResources(
  resources: RentalResources,
  expected: Set<string>,
  now: Date,
  minAgeMinutes: number = DEFAULT_ORPHAN_MIN_AGE_MINUTES
): OrphanPlan {
  return {
    vms: pickOrphans(resources.vms ?? [], expected, now, minAgeMinutes),
    disks: pickOrphans(resources.disks ?? [], expected, now, minAgeMinutes),
    snapshots: pickOrphans(resources.snapshots ?? [], expected, now, minAgeMinutes),
  };
}

export function hasOrphans(plan: OrphanPlan): boolean {
  return plan.vms.length + plan.disks.length + plan.snapshots.length > 0;
}
