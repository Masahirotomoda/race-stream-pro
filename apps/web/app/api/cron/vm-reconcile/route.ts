import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { callVmControl, getVmControlUrl } from "@/app/lib/vm-control";
import { vmPlanKeysForQuery } from "@/app/lib/vm/plan";
import {
  DEFAULT_ORPHAN_MIN_AGE_MINUTES,
  expectedActiveResourceNames,
  findOrphanResources,
  hasOrphans,
  type GceResource,
  type ReservationForVm,
} from "@/app/lib/vm/scheduling";

/**
 * GET /api/cron/vm-reconcile
 * 夜間に 1 回呼ぶ突合処理。
 *
 * ラベル `source=rsp-rental` の GCE リソース（VM / ディスク / スナップショット）を
 * rsp-vm-control から列挙し、対応する予約が無いものを削除する。
 * 払い出し直後の競合を避けるため、作成から一定時間（既定 120 分）未満は残す。
 *
 * クエリ:
 *   ?dry_run=1  … 削除せず対象だけ返す
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function minAgeMinutes(): number {
  const n = Number(process.env.VM_RECONCILE_MIN_AGE_MINUTES ?? DEFAULT_ORPHAN_MIN_AGE_MINUTES);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_ORPHAN_MIN_AGE_MINUTES;
}

function graceMinutes(): number {
  const n = Number(process.env.VM_DEPROVISION_GRACE_MINUTES ?? 15);
  return Number.isFinite(n) && n >= 0 ? n : 15;
}

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET ?? "";
  if (!secret) return true;
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

type RentalResourcesResponse = {
  ok?: boolean;
  vms?: GceResource[];
  disks?: GceResource[];
  snapshots?: GceResource[];
};

type CleanupResponse = {
  ok?: boolean;
  deleted?: { vms: string[]; disks: string[]; snapshots: string[] };
  errors?: Array<{ type: string; name: string; error: string }>;
};

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!getVmControlUrl()) {
    return NextResponse.json({ error: "VM_CONTROL_URL not configured" }, { status: 500 });
  }

  const dryRun = req.nextUrl.searchParams.get("dry_run") === "1";
  const now = new Date();
  const sb = createAdminClient();

  const { data: reservations, error } = await sb
    .from("reservations")
    .select("id,status,plan_key,end_at,provision_status,gcp_instance_name")
    .in("plan_key", vmPlanKeysForQuery());

  if (error) {
    console.error("[reconcile] failed to load reservations:", error.message);
    return NextResponse.json({ error: "DB error" }, { status: 500 });
  }

  const expected = expectedActiveResourceNames(
    (reservations ?? []) as ReservationForVm[],
    now,
    graceMinutes()
  );

  const resources = await callVmControl<RentalResourcesResponse>("/rental-resources");
  const plan = findOrphanResources(
    {
      vms: resources.vms ?? [],
      disks: resources.disks ?? [],
      snapshots: resources.snapshots ?? [],
    },
    expected,
    now,
    minAgeMinutes()
  );

  const base = {
    ts: now.toISOString(),
    dryRun,
    reservations: reservations?.length ?? 0,
    expectedNames: expected.size,
    found: {
      vms: resources.vms?.length ?? 0,
      disks: resources.disks?.length ?? 0,
      snapshots: resources.snapshots?.length ?? 0,
    },
    orphans: plan,
  };

  if (!hasOrphans(plan) || dryRun) {
    return NextResponse.json({ ...base, deleted: null });
  }

  const cleanup = await callVmControl<CleanupResponse>("/cleanup", {
    vms: plan.vms,
    disks: plan.disks,
    snapshots: plan.snapshots,
  });

  console.log(
    `[reconcile] deleted vms=${cleanup.deleted?.vms.length ?? 0} disks=${cleanup.deleted?.disks.length ?? 0} snapshots=${cleanup.deleted?.snapshots.length ?? 0}`
  );

  return NextResponse.json({
    ...base,
    deleted: cleanup.deleted ?? null,
    errors: cleanup.errors ?? [],
  });
}
