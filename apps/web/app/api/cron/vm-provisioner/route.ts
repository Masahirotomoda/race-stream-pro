import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { callVmControl, getVmControlUrl } from "@/app/lib/vm-control";
import { VM_RESOURCE_KIND, isVmPlanKey, vmPlanKeysForQuery } from "@/app/lib/vm/plan";
import { normalizeProvisionStatus } from "@/app/lib/vm/provision-status";
import {
  retryDecision,
  selectStaleRunningJobs,
  type JobAction,
  type JobStatus,
} from "@/app/lib/vm/job-status";
import { encryptRdpPassword } from "@/app/lib/vm/rdp";
import {
  DEFAULT_DEPROVISION_GRACE_MINUTES,
  selectDeprovisionDue,
  type ReservationForVm,
} from "@/app/lib/vm/scheduling";
import { paymentsEnabled, unpaidSweepSince } from "@/app/lib/payments/config";
import { UNPAID_TTL_MINUTES, selectUnpaidExpired } from "@/app/lib/payments/expiry";
import { expireCheckoutSession, isCheckoutSessionPaid } from "@/app/lib/payments/stripe";

/**
 * GET /api/cron/vm-provisioner
 * Cloud Scheduler から 5 分ごとに呼ばれる、払い出し・削除の唯一の実行経路。
 *
 * 0. 未払いのまま 30 分たった予約を自動キャンセル（決済が有効な環境のみ）
 * 1. ロックが切れた running ジョブを queued に戻す
 * 2. queued ジョブを順に rsp-vm-control へ渡す
 * 3. 終了時刻を過ぎた / キャンセルされた予約の deprovision ジョブを積む
 *
 * 予約の provision_status を書くのはこのルートだけ。vm-control は GCP 操作に専念する。
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STALE_LOCK_MS = 15 * 60 * 1000;
const MAX_JOBS_PER_RUN = 5;
const MAX_DEPROVISIONS_PER_RUN = 20;
const MAX_UNPAID_CANCELS_PER_RUN = 20;
const RETRY_BACKOFF_MS = 5 * 60 * 1000;

function maxAttempts(): number {
  const n = Number(process.env.VM_JOB_MAX_ATTEMPTS ?? 3);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 3;
}

function deprovisionGraceMinutes(): number {
  const n = Number(
    process.env.VM_DEPROVISION_GRACE_MINUTES ?? DEFAULT_DEPROVISION_GRACE_MINUTES
  );
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DEPROVISION_GRACE_MINUTES;
}

type JobRow = {
  id: string;
  reservation_id: string;
  action: JobAction;
  status: JobStatus;
  attempts: number | null;
  locked_at: string | null;
};

type ReservationRow = {
  id: string;
  status: string;
  plan_key: string;
  start_at: string;
  end_at: string;
  provision_status: string | null;
  gcp_instance_name: string | null;
  gcp_instance_zone: string | null;
};

type VmControlResponse = {
  ok?: boolean;
  vm_name?: string;
  ip?: string | null;
  rdp_host?: string | null;
  rdp_port?: number;
  rdp_username?: string;
  action?: string;
  zone?: string;
};

type JobResult = {
  job_id: string;
  action: JobAction;
  status: "succeeded" | "failed" | "requeued" | "skipped";
  error?: string;
};

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET ?? "";
  if (!secret) return true; // ローカル/未設定時は従来どおり素通し
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

function errorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.length > 2000 ? `${msg.slice(0, 2000)}…` : msg;
}

async function processJob(
  sb: ReturnType<typeof createAdminClient>,
  job: JobRow,
  now: Date
): Promise<JobResult> {
  const workerId = `cron-${process.pid}-${now.getTime()}`;
  const attempt = (job.attempts ?? 0) + 1;

  // 楽観的ロック（queued のときだけ running にできる）
  const { data: locked, error: lockErr } = await sb
    .from("provisioning_jobs")
    .update({
      status: "running",
      locked_at: now.toISOString(),
      locked_by: workerId,
      attempts: attempt,
    })
    .eq("id", job.id)
    .eq("status", "queued")
    .select("id")
    .maybeSingle();

  if (lockErr || !locked) {
    console.warn(`[cron] job ${job.id} was taken by another runner; skipping`);
    return { job_id: job.id, action: job.action, status: "skipped" };
  }

  try {
    const { data: reservation } = await sb
      .from("reservations")
      .select(
        "id,status,plan_key,start_at,end_at,provision_status,gcp_instance_name,gcp_instance_zone"
      )
      .eq("id", job.reservation_id)
      .maybeSingle<ReservationRow>();

    if (!reservation) throw new Error(`reservation ${job.reservation_id} not found`);
    if (!isVmPlanKey(reservation.plan_key)) {
      throw new Error(`plan ${reservation.plan_key} does not own a VM`);
    }

    if (job.action === "provision") {
      if (reservation.status !== "confirmed") {
        throw new Error(`reservation is ${reservation.status}; provision cancelled`);
      }
      if (
        normalizeProvisionStatus(reservation.provision_status) === "provisioned" &&
        reservation.gcp_instance_name
      ) {
        await sb
          .from("provisioning_jobs")
          .update({ status: "succeeded", locked_at: null, locked_by: null, last_error: null })
          .eq("id", job.id);
        return { job_id: job.id, action: "provision", status: "succeeded" };
      }

      await sb
        .from("reservations")
        .update({ provision_status: "provisioning" })
        .eq("id", reservation.id);

      const vm = await callVmControl<VmControlResponse>("/provision", {
        reservation_id: reservation.id,
      });

      const rdpHost = vm.rdp_host ?? vm.ip ?? null;
      const resourceData: Record<string, unknown> = {
        rdp_host: rdpHost,
        rdp_port: vm.rdp_port ?? 3389,
        username: vm.rdp_username ?? "obsadmin",
        provisioned_at: new Date().toISOString(),
        gcp_instance_name: vm.vm_name ?? null,
      };

      // パスワードは平文で保存しない。鍵未設定なら保存自体をスキップする。
      const plainPassword = process.env.OBS_VM_DEFAULT_PASSWORD ?? "";
      const encrypted = plainPassword ? encryptRdpPassword(plainPassword) : null;
      if (encrypted) {
        resourceData.password_enc = encrypted;
      } else {
        const { data: existing } = await sb
          .from("reservation_resources")
          .select("data")
          .eq("reservation_id", reservation.id)
          .eq("kind", VM_RESOURCE_KIND)
          .maybeSingle();
        const previous = (existing?.data as Record<string, unknown> | null)?.password_enc;
        if (typeof previous === "string") resourceData.password_enc = previous;
      }

      const { error: resourceErr } = await sb.from("reservation_resources").upsert(
        {
          reservation_id: reservation.id,
          kind: VM_RESOURCE_KIND,
          data: resourceData,
        },
        { onConflict: "reservation_id,kind" }
      );
      if (resourceErr) throw new Error(`failed to save reservation_resources: ${resourceErr.message}`);

      await sb
        .from("reservations")
        .update({
          gcp_instance_name: vm.vm_name ?? reservation.gcp_instance_name,
          gcp_instance_zone: vm.zone ?? reservation.gcp_instance_zone,
          provision_status: "provisioned",
        })
        .eq("id", reservation.id);
    } else {
      await sb
        .from("reservations")
        .update({ provision_status: "deprovisioning" })
        .eq("id", reservation.id);

      await callVmControl("/deprovision", {
        reservation_id: reservation.id,
        vm_name: reservation.gcp_instance_name ?? undefined,
      });

      await sb
        .from("reservation_resources")
        .delete()
        .eq("reservation_id", reservation.id)
        .eq("kind", VM_RESOURCE_KIND);

      await sb
        .from("reservations")
        .update({ gcp_instance_name: null, provision_status: "deprovisioned" })
        .eq("id", reservation.id);
    }

    await sb
      .from("provisioning_jobs")
      .update({ status: "succeeded", locked_at: null, locked_by: null, last_error: null })
      .eq("id", job.id);

    console.log(`[cron] ✅ ${job.action} succeeded for reservation ${job.reservation_id}`);
    return { job_id: job.id, action: job.action, status: "succeeded" };
  } catch (e) {
    const msg = errorMessage(e);
    const decision = retryDecision(attempt, maxAttempts());
    const nextStatus: JobStatus = decision === "requeue" ? "queued" : "failed";

    if (job.action === "provision") {
      await sb
        .from("reservations")
        .update({ provision_status: "failed" })
        .eq("id", job.reservation_id)
        .in("provision_status", ["queued", "provisioning", "failed"]);
    }

    await sb
      .from("provisioning_jobs")
      .update({
        status: nextStatus,
        last_error: msg,
        locked_at: null,
        locked_by: null,
        ...(nextStatus === "queued"
          ? { run_at: new Date(Date.now() + RETRY_BACKOFF_MS).toISOString() }
          : {}),
      })
      .eq("id", job.id);

    console.error(`[cron] ❌ ${job.action} job ${job.id} failed (attempt ${attempt}/${maxAttempts()}):`, msg);
    return {
      job_id: job.id,
      action: job.action,
      status: decision === "requeue" ? "requeued" : "failed",
      error: msg,
    };
  }
}

/** 終了済み / キャンセル済みの予約に deprovision ジョブを積む。 */
async function enqueueDueDeprovisions(
  sb: ReturnType<typeof createAdminClient>,
  now: Date
): Promise<number> {
  const graceIso = new Date(
    now.getTime() - deprovisionGraceMinutes() * 60_000
  ).toISOString();

  const cancelledP = sb
    .from("reservations")
    .select("id,status,plan_key,end_at,provision_status")
    .in("plan_key", vmPlanKeysForQuery())
    .eq("status", "cancelled")
    .in("provision_status", ["queued", "provisioning", "provisioned", "failed"]);

  const endedP = sb
    .from("reservations")
    .select("id,status,plan_key,end_at,provision_status")
    .in("plan_key", vmPlanKeysForQuery())
    .eq("status", "confirmed")
    .eq("provision_status", "provisioned")
    .lt("end_at", graceIso);

  const [cancelled, ended] = await Promise.all([cancelledP, endedP]);
  if (cancelled.error || ended.error) {
    console.error("[cron] failed to load deprovision candidates", cancelled.error, ended.error);
    return 0;
  }

  const byId = new Map<string, ReservationForVm>();
  for (const row of [...(cancelled.data ?? []), ...(ended.data ?? [])] as ReservationForVm[]) {
    byId.set(row.id, row);
  }

  const due = selectDeprovisionDue([...byId.values()], now, deprovisionGraceMinutes()).slice(
    0,
    MAX_DEPROVISIONS_PER_RUN
  );

  let queued = 0;
  for (const { reservation, reason } of due) {
    const { data: active } = await sb
      .from("provisioning_jobs")
      .select("id")
      .eq("reservation_id", reservation.id)
      .eq("action", "deprovision")
      .in("status", ["queued", "running"])
      .limit(1);
    if (active && active.length > 0) continue;

    const { error } = await sb.from("provisioning_jobs").insert({
      reservation_id: reservation.id,
      action: "deprovision",
      status: "queued",
      run_at: now.toISOString(),
    });
    // 23505 = 一意インデックス（同時実行）で既に積まれている
    if (error && error.code !== "23505") {
      console.error(`[cron] failed to enqueue deprovision for ${reservation.id}:`, error.message);
      continue;
    }
    if (!error) {
      await sb
        .from("reservations")
        .update({ provision_status: "deprovisioning" })
        .eq("id", reservation.id);
      queued += 1;
      console.log(`[cron] deprovision queued for ${reservation.id} (${reason})`);
    }
  }
  return queued;
}

/**
 * 未払いのまま 30 分たった予約を自動キャンセルする（決済が有効な環境のみ）。
 *
 * - 管理者が手動で確定した予約（status=confirmed）は対象外
 * - カード決済に失敗したまま（payment_status=failed）の予約も未入金として対象にする
 * - `UNPAID_SWEEP_SINCE` があれば、それより前に作られた予約は対象外
 *   （決済を有効にした瞬間に既存の pending が一斉に消えるのを防ぐ）
 * - 支払い済み・決済完了済みのセッションはキャンセルしない（入金と競合させない）
 * - 予約 ID と現在の状態を条件に更新するので、同時実行でも 1 回しか成立しない
 * - Stripe 側の Checkout Session が open なら期限切れにして、後からの支払いを止める
 */
async function cancelExpiredUnpaid(
  sb: ReturnType<typeof createAdminClient>,
  now: Date
): Promise<number> {
  if (!paymentsEnabled()) return 0;

  const cutoff = new Date(now.getTime() - UNPAID_TTL_MINUTES * 60_000).toISOString();
  const since = unpaidSweepSince();

  let query = sb
    .from("reservations")
    .select("id,status,payment_status,created_at,stripe_checkout_session_id")
    .eq("status", "pending")
    .in("payment_status", ["unpaid", "failed"])
    .lte("created_at", cutoff);
  if (since) query = query.gte("created_at", since);

  const { data, error } = await query.limit(MAX_UNPAID_CANCELS_PER_RUN);

  if (error) {
    console.error("[cron] failed to load unpaid reservations:", error.message);
    return 0;
  }

  let cancelled = 0;

  for (const row of selectUnpaidExpired(data ?? [], now)) {
    // 入金と競合しないように、キャンセルする前にセッションの状態を見る
    const sessionPaid = await isCheckoutSessionPaid(row.stripe_checkout_session_id);
    if (sessionPaid === true) {
      console.warn(
        `[cron] skip auto-cancel (checkout session already paid): ${row.id}`
      );
      continue;
    }
    if (sessionPaid === null) {
      // 確認できなかった。入金済みを消すより、次回（5 分後）に回すほうが安全
      console.warn(`[cron] skip auto-cancel (cannot verify session): ${row.id}`);
      continue;
    }

    const { data: updated, error: updErr } = await sb
      .from("reservations")
      .update({ status: "cancelled" })
      .eq("id", row.id)
      .eq("status", "pending")
      .in("payment_status", ["unpaid", "failed"])
      .select("id")
      .maybeSingle();
    if (updErr) {
      console.error(`[cron] failed to cancel unpaid ${row.id}:`, updErr.message);
      continue;
    }
    // 同時に webhook が入金を書いた等で条件が外れたら、何もせず次回に回す
    if (!updated) continue;

    cancelled += 1;
    console.log(`[cron] unpaid reservation auto-cancelled: ${row.id}`);

    // 自動キャンセル後に古い決済ページから支払われるのを防ぐ
    await expireCheckoutSession(row.stripe_checkout_session_id);
  }

  return cancelled;
}

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const sb = createAdminClient();
  const now = new Date();

  // 0. 未払いの自動キャンセル（VM の設定有無に関係なく実行する）
  let expiredUnpaid = 0;
  try {
    expiredUnpaid = await cancelExpiredUnpaid(sb, now);
  } catch (e) {
    console.error("[cron] unpaid sweep failed:", errorMessage(e));
  }

  if (!getVmControlUrl()) {
    return NextResponse.json(
      { error: "VM_CONTROL_URL not configured", expiredUnpaid },
      { status: 500 }
    );
  }

  const results: JobResult[] = [];
  let staleReset = 0;

  // 1. ロック失効した running ジョブを戻す
  const { data: running } = await sb
    .from("provisioning_jobs")
    .select("id,status,locked_at,attempts")
    .eq("status", "running")
    .limit(50);

  for (const job of selectStaleRunningJobs(running ?? [], now, STALE_LOCK_MS)) {
    const { error } = await sb
      .from("provisioning_jobs")
      .update({
        status: "queued",
        locked_at: null,
        locked_by: null,
        last_error: "stale lock reset",
        run_at: now.toISOString(),
      })
      .eq("id", job.id)
      .eq("status", "running");
    if (!error) staleReset += 1;
  }

  // 2. queued ジョブの実行
  const { data: jobs, error: jobsErr } = await sb
    .from("provisioning_jobs")
    .select("id,reservation_id,action,status,attempts,locked_at")
    .eq("status", "queued")
    .lte("run_at", now.toISOString())
    .order("run_at", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(MAX_JOBS_PER_RUN);

  if (jobsErr) {
    console.error("[cron/vm-provisioner] Failed to fetch jobs:", jobsErr);
    return NextResponse.json({ error: "DB error" }, { status: 500 });
  }

  for (const job of (jobs ?? []) as JobRow[]) {
    results.push(await processJob(sb, job, now));
  }

  // 3. 終了・キャンセル分の deprovision 投入
  let deprovisionQueued = 0;
  try {
    deprovisionQueued = await enqueueDueDeprovisions(sb, now);
  } catch (e) {
    console.error("[cron] deprovision sweep failed:", errorMessage(e));
  }

  const processed = results.filter((r) => r.status !== "skipped").length;
  return NextResponse.json({
    processed,
    results,
    staleReset,
    deprovisionQueued,
    expiredUnpaid,
    ts: now.toISOString(),
  });
}
