import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { normalizeProvisionStatus } from "@/app/lib/vm/provision-status";
import { isVmPlanKey } from "@/app/lib/vm/plan";
import { shouldEnqueueProvision, type ReservationForVm } from "@/app/lib/vm/scheduling";

/**
 * 予約の確定・キャンセルに伴う払い出しジョブの投入。
 *
 * 管理画面（手動確定）と Stripe webhook（入金確定）の両方から呼ぶため、
 * Route Handler から切り出してある。二重投入は
 * - アプリ側の active ジョブ確認
 * - DB の部分一意インデックス（23505）
 * の二段で防ぐ。
 */

type Admin = ReturnType<typeof createAdminClient>;

/**
 * 確定時に provision ジョブを積む。
 * - VM プラン以外は何もしない
 * - すでに queued 以降（provisioning / provisioned / deprovisioning）ならスキップ
 * - 同一 action の active ジョブがあればスキップ（DB の一意インデックスでも防ぐ）
 */
export async function enqueueProvisionJob(
  admin: Admin,
  reservationId: string
): Promise<string | null> {
  const { data } = await admin
    .from("reservations")
    .select("id, status, plan_key, end_at, provision_status")
    .eq("id", reservationId)
    .maybeSingle();

  const reservation = data as ReservationForVm | null;
  if (!reservation || !shouldEnqueueProvision(reservation, new Date())) return null;

  const { data: active } = await admin
    .from("provisioning_jobs")
    .select("id")
    .eq("reservation_id", reservationId)
    .eq("action", "provision")
    .in("status", ["queued", "running"])
    .limit(1);
  if (active && active.length > 0) return active[0].id;

  const { data: job, error } = await admin
    .from("provisioning_jobs")
    .insert({
      reservation_id: reservationId,
      action: "provision",
      status: "queued",
      run_at: new Date().toISOString(),
    })
    .select("id")
    .maybeSingle();

  if (error) {
    // 23505 = 一意インデックス（同時実行）
    if (error.code === "23505") return null;
    throw new Error(error.message);
  }

  await admin.from("reservations").update({ provision_status: "queued" }).eq("id", reservationId);

  return job?.id ?? null;
}

/**
 * キャンセル時に deprovision ジョブを積む。
 * すでに削除済み / 削除中なら何もしない。
 */
export async function enqueueDeprovisionJob(
  admin: Admin,
  reservationId: string
): Promise<string | null> {
  const { data } = await admin
    .from("reservations")
    .select("id, plan_key, provision_status")
    .eq("id", reservationId)
    .maybeSingle();

  const state = normalizeProvisionStatus(data?.provision_status);
  const planKey = data?.plan_key as string | undefined;
  if (!planKey || !isVmPlanKey(planKey)) return null;
  if (state === null || state === "deprovisioned" || state === "deprovisioning") return null;

  const { data: active } = await admin
    .from("provisioning_jobs")
    .select("id")
    .eq("reservation_id", reservationId)
    .eq("action", "deprovision")
    .in("status", ["queued", "running"])
    .limit(1);
  if (active && active.length > 0) return active[0].id;

  const { data: job, error } = await admin
    .from("provisioning_jobs")
    .insert({
      reservation_id: reservationId,
      action: "deprovision",
      status: "queued",
      run_at: new Date().toISOString(),
    })
    .select("id")
    .maybeSingle();

  if (error) {
    if (error.code === "23505") return null;
    throw new Error(error.message);
  }

  await admin
    .from("reservations")
    .update({ provision_status: "deprovisioning" })
    .eq("id", reservationId);

  return job?.id ?? null;
}
