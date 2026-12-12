import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { isAdmin } from "@/app/lib/admin";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import {
  planAdminAction,
  type AdminActionKind,
  type AdminActionPlan,
  type AdminJobRow,
} from "@/app/lib/vm/admin-actions";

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

type AdminClient = ReturnType<typeof createAdminClient>;

/**
 * 判断（planAdminAction）に従ってジョブを積む。
 * - 失敗した既存ジョブがあれば、その 1 本を queued に戻す（履歴を増やさない）
 * - 無ければ新規に積む
 * - 実行中ジョブとの衝突は DB の部分一意インデックスでも止まる（23505）
 */
async function applyAdminAction(
  admin: AdminClient,
  reservationId: string,
  plan: Extract<AdminActionPlan, { kind: "requeue" }>
): Promise<{ jobId: string | null; requeued: boolean }> {
  let jobId = plan.jobId;

  if (jobId) {
    const { data: updated, error } = await admin
      .from("provisioning_jobs")
      .update({
        status: "queued",
        attempts: plan.resetAttempts ? 0 : undefined,
        last_error: null,
        locked_at: null,
        locked_by: null,
        run_at: new Date().toISOString(),
      })
      .eq("id", jobId)
      .in("status", ["failed", "succeeded"])
      .select("id");

    if (error) {
      if (error.code === "23505") throw Object.assign(new Error("already queued"), { code: "23505" });
      throw error;
    }
    // 直後に cron が拾って running になっていた場合は更新できていない
    if (!updated || updated.length === 0) {
      throw Object.assign(new Error("job is no longer retryable"), { code: "23505" });
    }
  } else {
    const { data: job, error } = await admin
      .from("provisioning_jobs")
      .insert({
        reservation_id: reservationId,
        action: plan.action,
        status: "queued",
        run_at: new Date().toISOString(),
      })
      .select("id")
      .single();

    if (error) {
      if (error.code === "23505") throw Object.assign(new Error("already queued"), { code: "23505" });
      throw error;
    }
    jobId = job?.id ?? null;
  }

  await admin
    .from("reservations")
    .update({ provision_status: plan.nextProvisionStatus })
    .eq("id", reservationId);

  return { jobId, requeued: Boolean(plan.jobId) };
}

async function loadAndPlan(
  admin: AdminClient,
  reservationId: string,
  action: AdminActionKind
): Promise<{ plan: AdminActionPlan; reservation: any | null }> {
  const { data: reservation } = await admin
    .from("reservations")
    .select("id, plan_key, status, provision_status")
    .eq("id", reservationId)
    .maybeSingle();

  const { data: jobs } = await admin
    .from("provisioning_jobs")
    .select("id, action, status, attempts, created_at, last_error")
    .eq("reservation_id", reservationId)
    .order("created_at", { ascending: false })
    .limit(20);

  const plan = planAdminAction({
    action,
    reservation: reservation
      ? {
          id: reservation.id,
          plan_key: reservation.plan_key,
          provision_status: reservation.provision_status,
        }
      : null,
    jobs: (jobs ?? []) as AdminJobRow[],
  });

  return { plan, reservation };
}

function skipResponse(plan: Extract<AdminActionPlan, { kind: "skip" }>, action: AdminActionKind) {
  return NextResponse.json({
    skipped: true,
    action,
    reason: plan.reason,
    job_id: plan.jobId,
    provision_status: plan.provisionStatus,
  });
}

/**
 * POST /api/admin/reservations/[id]/vm-provision
 * body: { action?: "provision" | "retry-provision" | "deprovision" }
 *
 * 「provision」は従来どおり払い出しの投入。すでに実行中なら何もしない。
 * 「retry-provision」は失敗した provision ジョブを queued に戻して再実行する。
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
  const body = await req.json().catch(() => ({}));
  const rawAction = body?.action;
  const action: AdminActionKind | null =
    rawAction === "deprovision"
      ? "deprovision"
      : rawAction === "retry-provision" || rawAction === "retry" || rawAction === "provision" || rawAction === undefined
        ? "retry-provision"
        : null;

  if (!action) {
    return NextResponse.json({ error: `unknown action: ${rawAction}` }, { status: 400 });
  }

  const admin = createAdminClient();

  try {
    const { plan } = await loadAndPlan(admin, id, action);
    if (plan.kind === "skip") return skipResponse(plan, action);

    const { jobId, requeued } = await applyAdminAction(admin, id, plan);
    console.log("[vm-provision] enqueued", { id, action, jobId, requeued });
    return NextResponse.json({
      job_id: jobId,
      action: plan.action,
      status: "queued",
      requeued,
    });
  } catch (e: unknown) {
    const code = (e as { code?: string })?.code;
    if (code === "23505") {
      return NextResponse.json({
        skipped: true,
        action,
        reason: "already_active",
      });
    }
    console.error("[vm-provision] failed", e);
    return NextResponse.json({ error: "Failed to queue job" }, { status: 500 });
  }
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

  try {
    const { plan } = await loadAndPlan(admin, id, "deprovision");
    if (plan.kind === "skip") return skipResponse(plan, "deprovision");

    const { jobId, requeued } = await applyAdminAction(admin, id, plan);
    console.log("[vm-provision] enqueued", { id, action: "deprovision", jobId, requeued });
    return NextResponse.json({
      job_id: jobId,
      action: "deprovision",
      status: "queued",
      requeued,
    });
  } catch (e: unknown) {
    const code = (e as { code?: string })?.code;
    if (code === "23505") {
      return NextResponse.json({ skipped: true, action: "deprovision", reason: "already_active" });
    }
    console.error("[vm-provision] failed", e);
    return NextResponse.json({ error: "Failed to queue deprovision job" }, { status: 500 });
  }
}
