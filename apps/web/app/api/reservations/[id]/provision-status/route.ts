import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/app/lib/supabase/server";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { isAdmin } from "@/app/lib/admin";
import { decryptRdpPassword } from "@/app/lib/vm/rdp";
import { VM_RESOURCE_KIND } from "@/app/lib/vm/plan";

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

  const { data: job } = await admin
    .from("provisioning_jobs")
    .select("status, last_error, attempts")
    .eq("reservation_id", id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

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
    job_error: job?.last_error ?? null,
    job_attempts: job?.attempts ?? 0,
    rdp_host: rdpData?.rdp_host ?? null,
    rdp_port: rdpData?.rdp_port ?? null,
    username: rdpData?.username ?? null,
    // 復号できたときだけ返す（鍵未設定・旧平文は null）
    rdp_password: decryptRdpPassword(rdpData?.password_enc),
  });
}
