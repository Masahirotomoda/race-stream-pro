import { NextResponse } from "next/server";
import { createClient } from "@/app/lib/supabase/server";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { isAdmin } from "@/app/lib/admin";
import { decryptRdpPassword } from "@/app/lib/vm/rdp";
import { VM_RESOURCE_KIND, vmPlanKeysForQuery } from "@/app/lib/vm/plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/admin/vms
 * VM プランの予約一覧と稼働状況。RDP パスワードは管理者にだけ復号して返す。
 */
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user || !isAdmin(user.email)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const admin = createAdminClient();

  const { data: reservations, error: resErr } = await admin
    .from("reservations")
    .select(`
      id,
      status,
      provision_status,
      plan_key,
      gcp_instance_name,
      gcp_instance_zone,
      start_at,
      end_at,
      user_id
    `)
    .in("plan_key", vmPlanKeysForQuery())
    .order("start_at", { ascending: false })
    .limit(50);

  if (resErr) {
    console.error("[api/admin/vms] DB error:", resErr);
    return NextResponse.json({ error: "DB error" }, { status: 500 });
  }

  const reservationIds = (reservations ?? []).map((r) => r.id);
  const resourceMap: Record<
    string,
    { rdp_host?: string; rdp_port?: number; username?: string; rdp_password?: string | null }
  > = {};

  if (reservationIds.length > 0) {
    const { data: resources } = await admin
      .from("reservation_resources")
      .select("reservation_id, data")
      .in("reservation_id", reservationIds)
      .eq("kind", VM_RESOURCE_KIND);

    for (const r of resources ?? []) {
      const d = r.data as {
        rdp_host?: string;
        rdp_port?: number;
        username?: string;
        password_enc?: string;
      } | null;
      resourceMap[r.reservation_id] = {
        rdp_host: d?.rdp_host,
        rdp_port: d?.rdp_port,
        username: d?.username,
        rdp_password: decryptRdpPassword(d?.password_enc),
      };
    }
  }

  const result = (reservations ?? []).map((r) => ({
    ...r,
    windows_obs: resourceMap[r.id] ?? null,
  }));

  return NextResponse.json({ reservations: result });
}
