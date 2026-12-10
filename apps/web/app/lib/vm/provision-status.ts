/**
 * reservations.provision_status の語彙。
 *
 * 正: null / `queued` / `provisioning` / `provisioned` /
 *     `deprovisioning` / `deprovisioned` / `failed`
 *
 * ジョブ（provisioning_jobs.status）とは別物。予約側は「VM が今どういう
 * 状態か」を表し、ジョブ側は「1 回の実行がどう終わったか」を表す。
 */

export const PROVISION_STATUSES = [
  "queued",
  "provisioning",
  "provisioned",
  "deprovisioning",
  "deprovisioned",
  "failed",
] as const;

export type ProvisionStatus = (typeof PROVISION_STATUSES)[number];

/** 旧実装が書いていた値を正しい語彙へ寄せる。 */
const LEGACY_MAP: Record<string, ProvisionStatus> = {
  running: "provisioned", // vm-control が VM 作成後に書いていた
  ready: "provisioned",
  error: "failed",
  stopping: "deprovisioning",
  deleted: "deprovisioned",
};

export function normalizeProvisionStatus(value: unknown): ProvisionStatus | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") return null;
  if ((PROVISION_STATUSES as readonly string[]).includes(value)) {
    return value as ProvisionStatus;
  }
  return LEGACY_MAP[value] ?? null;
}

export function isProvisioned(value: unknown): boolean {
  return normalizeProvisionStatus(value) === "provisioned";
}

/** VM が存在する（または作ろうとしている）状態か。 */
export function ownsVmResources(value: unknown): boolean {
  const s = normalizeProvisionStatus(value);
  return s === "queued" || s === "provisioning" || s === "provisioned";
}

/**
 * 確定時の provision ジョブ投入をスキップすべき状態か。
 * 「queued 以降ならスキップ」= すでに手が動いている。
 */
export function shouldSkipProvisionEnqueue(value: unknown): boolean {
  const s = normalizeProvisionStatus(value);
  return (
    s === "queued" ||
    s === "provisioning" ||
    s === "provisioned" ||
    s === "deprovisioning"
  );
}
