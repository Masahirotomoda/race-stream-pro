import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/app/lib/supabase/server";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { isAdmin } from "@/app/lib/admin";
import { decryptRdpPassword } from "@/app/lib/vm/rdp";
import { VM_RESOURCE_KIND } from "@/app/lib/vm/plan";
import { DEFAULT_MAX_PROVISION_ATTEMPTS } from "@/app/lib/vm/status-view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/reservations/[id]/provision-status
 * 予約者本人（または管理者）に VM の状態を返す。
 * RDP パスワードは保存時に暗号化してあり、ここで復号して返す。
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createClient();

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // 認可のため先に admin で読み、所有者か管理者かを確かめる
  const admin = createAdminClient();
  const { data: reservation, error: resErr } = await admin
    .from("reservations")
    .select("id, user_id, plan_key, provision_status")
    .eq("id", id)
    .maybeSingle();

  if (resErr || !reservation) {
    return NextResponse.json({ error: "Reservation not found" }, { status: 404 });
  }

  const allowed = reservation.user_id === user.id || isAdmin(user.email);
  if (!allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const userIsAdmin = isAdmin(user.email);
  const { data: jobs } = await admin
    .from("provisioning_jobs")
    .select("id, action, status, last_error, attempts, created_at, updated_at, run_at")
    .eq("reservation_id", id)
    .order("created_at", { ascending: false })
    .limit(10);

  // 表示に使うのは provision の最新ジョブ。無ければ最新のジョブ。
  const job =
    (jobs ?? []).find((j) => j.action === "provision") ?? (jobs ?? [])[0] ?? null;
  const activeJob =
    (jobs ?? []).find((j) => j.status === "queued" || j.status === "running") ?? null;

  const { data: resource } = await admin
    .from("reservation_resources")
    .select("data")
    .eq("reservation_id", id)
    .eq("kind", VM_RESOURCE_KIND)
    .maybeSingle();

  const rdpData = resource?.data as
    | {
        rdp_host?: string;
        rdp_port?: number;
        username?: string;
        password?: string; // 旧データ（平文）。移行後は存在しない
        password_enc?: string;
      }
    | null;

  return NextResponse.json({
    provision_status: reservation.provision_status,
    plan_key: reservation.plan_key,
    job_status: job?.status ?? null,
    // 失敗の詳細は管理者だけに返す（利用者にはサポート案内のみ）
    job_error: userIsAdmin ? job?.last_error ?? null : null,
    job_attempts: job?.attempts ?? 0,
    job_max_attempts: DEFAULT_MAX_PROVISION_ATTEMPTS,
    // 経過時間の表示に使う（現在のジョブが積まれた時刻）
    job_created_at: job?.created_at ?? null,
    // 再実行で queued に戻した場合は run_at が新しい（経過時間はこちらを優先）
    job_run_at: job?.run_at ?? null,
    job_updated_at: job?.updated_at ?? null,
    is_admin: userIsAdmin,
    active_job: activeJob
      ? { id: activeJob.id, action: activeJob.action, status: activeJob.status }
      : null,
    rdp_host: rdpData?.rdp_host ?? null,
    rdp_port: rdpData?.rdp_port ?? null,
    username: rdpData?.username ?? null,
    // 復号できたときだけ返す（鍵未設定・旧平文は null）
    rdp_password: decryptRdpPassword(rdpData?.password_enc),
  });
}
