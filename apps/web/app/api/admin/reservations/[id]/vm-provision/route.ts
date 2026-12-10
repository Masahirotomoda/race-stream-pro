import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { isAdmin } from "@/app/lib/admin";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { isVmPlanKey } from "@/app/lib/vm/plan";
import {
  normalizeProvisionStatus,
  shouldSkipProvisionEnqueue,
} from "@/app/lib/vm/provision-status";

export const runtime = "nodejs";

async function getUser() {
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() { return cookieStore.getAll(); },
        setAll(cs: any[]) {
          cs.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options)
          );
        },
      },
    }
  );
  return (await supabase.auth.getUser()).data.user;
}

/**
 * POST /api/admin/reservations/[id]/vm-provision
 * body: { action?: "provision" | "deprovision" }
 * 管理者による手動の払い出し / 削除。実処理は cron が行うため、ここでは
 * ジョブを積むだけ（二重投入しない）。
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getUser();
  if (!user || !isAdmin(user.email)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id } = await params;
  const admin = createAdminClient();

  const { data: reservation, error: resErr } = await admin
    .from("reservations")
    .select("id, plan_key, status, provision_status, gcp_instance_name")
    .eq("id", id)
    .single();

  if (resErr || !reservation) {
    return NextResponse.json({ error: "Reservation not found" }, { status: 404 });
  }

  if (!isVmPlanKey(reservation.plan_key)) {
    return NextResponse.json(
      { error: `This plan (${reservation.plan_key}) does not support VM provisioning` },
      { status: 400 }
    );
  }

  const body = await req.json().catch(() => ({}));
  const action: "provision" | "deprovision" = body.action === "deprovision" ? "deprovision" : "provision";
  const state = normalizeProvisionStatus(reservation.provision_status);

  if (action === "provision") {
    if (shouldSkipProvisionEnqueue(state)) {
      return NextResponse.json({
        skipped: true,
        action,
        provision_status: state,
        reason: "provision is already queued or done",
      });
    }
  } else if (!state || (state === "deprovisioned")) {
    return NextResponse.json({
      skipped: true,
      action,
      provision_status: state,
      reason: "nothing to deprovision",
    });
  }

  const { data: active } = await admin
    .from("provisioning_jobs")
    .select("id, status")
    .eq("reservation_id", id)
    .eq("action", action)
    .in("status", ["queued", "running"])
    .limit(1);

  if (active && active.length > 0) {
    return NextResponse.json({
      skipped: true,
      action,
      job_id: active[0].id,
      reason: "a job of the same action is already queued",
    });
  }

  const nextProvisionStatus = action === "provision" ? "queued" : "deprovisioning";

  const { data: job, error: jobErr } = await admin
    .from("provisioning_jobs")
    .insert({
      reservation_id: id,
      action,
      status: "queued",
      run_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (jobErr) {
    // 23505 = 一意インデックス（同時実行）
    if (jobErr.code === "23505") {
      return NextResponse.json({ skipped: true, action, reason: "already queued" });
    }
    console.error("[vm-provision] Failed to insert job:", jobErr);
    return NextResponse.json({ error: "Failed to queue job" }, { status: 500 });
  }

  await admin
    .from("reservations")
    .update({ provision_status: nextProvisionStatus })
    .eq("id", id);

  return NextResponse.json({ job_id: job.id, action, status: "queued" });
}

/** DELETE /api/admin/reservations/[id]/vm-provision  手動削除（deprovision ジョブ投入） */
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getUser();
  if (!user || !isAdmin(user.email)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id } = await params;
  const admin = createAdminClient();

  const { data: reservation, error: resErr } = await admin
    .from("reservations")
    .select("id, plan_key, provision_status")
    .eq("id", id)
    .single();

  if (resErr || !reservation) {
    return NextResponse.json({ error: "Reservation not found" }, { status: 404 });
  }

  if (!isVmPlanKey(reservation.plan_key)) {
    return NextResponse.json({ error: "Not a VM plan" }, { status: 400 });
  }

  const state = normalizeProvisionStatus(reservation.provision_status);
  if (!state || state === "deprovisioned" || state === "deprovisioning") {
    return NextResponse.json({ skipped: true, action: "deprovision", provision_status: state });
  }

  const { data: active } = await admin
    .from("provisioning_jobs")
    .select("id")
    .eq("reservation_id", id)
    .eq("action", "deprovision")
    .in("status", ["queued", "running"])
    .limit(1);

  if (active && active.length > 0) {
    return NextResponse.json({ job_id: active[0].id, action: "deprovision", status: "queued" });
  }

  const { data: job, error: jobErr } = await admin
    .from("provisioning_jobs")
    .insert({
      reservation_id: id,
      action: "deprovision",
      status: "queued",
      run_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (jobErr) {
    return NextResponse.json({ error: "Failed to queue deprovision job" }, { status: 500 });
  }

  await admin
    .from("reservations")
    .update({ provision_status: "deprovisioning" })
    .eq("id", id);

  return NextResponse.json({ job_id: job.id, action: "deprovision", status: "queued" });
}
