import { describe, expect, it } from "vitest";
import {
  DEFAULT_MANUAL_ACTION_COOLDOWN_SECONDS,
  planAdminAction,
  type AdminJobRow,
} from "../../app/lib/vm/admin-actions";

const NOW = new Date("2026-12-11T10:10:00Z");

function secondsAgo(s: number): string {
  return new Date(NOW.getTime() - s * 1000).toISOString();
}

const reservation = {
  id: "res-1",
  plan_key: "srt_obs",
  provision_status: "failed" as string | null,
};

function job(over: Partial<AdminJobRow>): AdminJobRow {
  return {
    id: "job-1",
    action: "provision",
    status: "failed",
    attempts: 1,
    created_at: secondsAgo(600),
    last_error: "boom",
    ...over,
  };
}

describe("planAdminAction (retry-provision)", () => {
  it("requeues the failed provision job", () => {
    const plan = planAdminAction({
      action: "retry-provision",
      reservation,
      jobs: [job({})],
      now: NOW,
    });
    expect(plan).toEqual({
      kind: "requeue",
      action: "provision",
      jobId: "job-1",
      resetAttempts: true,
      nextProvisionStatus: "queued",
    });
  });

  it("inserts a new job when there is no earlier attempt", () => {
    const plan = planAdminAction({
      action: "retry-provision",
      reservation: { ...reservation, provision_status: null },
      jobs: [],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "requeue", jobId: null, nextProvisionStatus: "queued" });
  });

  it("refuses while a provision job is already queued (double execution)", () => {
    const plan = planAdminAction({
      action: "retry-provision",
      reservation,
      jobs: [job({ id: "job-active", status: "queued", created_at: secondsAgo(5) })],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "skip", reason: "already_active", jobId: "job-active" });
  });

  it("refuses while a provision job is running", () => {
    const plan = planAdminAction({
      action: "retry-provision",
      reservation,
      jobs: [job({ id: "job-run", status: "running", created_at: secondsAgo(30) })],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "skip", reason: "already_active" });
  });

  it("refuses a second click inside the cooldown window", () => {
    const plan = planAdminAction({
      action: "retry-provision",
      reservation,
      jobs: [
        job({
          status: "failed",
          created_at: secondsAgo(DEFAULT_MANUAL_ACTION_COOLDOWN_SECONDS - 5),
        }),
      ],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "skip", reason: "cooldown" });
  });

  it("allows the retry again once the cooldown has passed", () => {
    const plan = planAdminAction({
      action: "retry-provision",
      reservation,
      jobs: [
        job({
          status: "failed",
          created_at: secondsAgo(DEFAULT_MANUAL_ACTION_COOLDOWN_SECONDS + 1),
        }),
      ],
      now: NOW,
    });
    expect(plan.kind).toBe("requeue");
  });

  it("does nothing when the VM is already provisioned and the job succeeded", () => {
    const plan = planAdminAction({
      action: "retry-provision",
      reservation: { ...reservation, provision_status: "provisioned" },
      jobs: [job({ status: "succeeded", created_at: secondsAgo(3600) })],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "skip", reason: "already_done" });
  });

  it("never provisions twice when a VM already exists, even after a failed job", () => {
    const plan = planAdminAction({
      action: "retry-provision",
      reservation: { ...reservation, provision_status: "provisioned" },
      jobs: [job({ status: "failed", created_at: secondsAgo(3600) })],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "skip", reason: "already_done" });
  });

  it("refuses while the VM is being torn down", () => {
    const plan = planAdminAction({
      action: "retry-provision",
      reservation: { ...reservation, provision_status: "deprovisioning" },
      jobs: [job({ action: "deprovision", status: "running" })],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "skip", reason: "deprovisioning" });
  });

  it("rejects non-VM plans and unknown reservations", () => {
    expect(
      planAdminAction({
        action: "retry-provision",
        reservation: { ...reservation, plan_key: "srt_only" },
        jobs: [],
        now: NOW,
      })
    ).toMatchObject({ kind: "skip", reason: "not_vm_plan" });

    expect(
      planAdminAction({ action: "retry-provision", reservation: null, jobs: [], now: NOW })
    ).toMatchObject({ kind: "skip", reason: "not_found" });
  });
});

describe("planAdminAction (deprovision)", () => {
  it("requeues a failed deprovision job", () => {
    const plan = planAdminAction({
      action: "deprovision",
      reservation: { ...reservation, provision_status: "provisioned" },
      jobs: [job({ id: "job-dep", action: "deprovision", status: "failed" })],
      now: NOW,
    });
    expect(plan).toEqual({
      kind: "requeue",
      action: "deprovision",
      jobId: "job-dep",
      resetAttempts: true,
      nextProvisionStatus: "deprovisioning",
    });
  });

  it("refuses when no VM was ever allocated", () => {
    const plan = planAdminAction({
      action: "deprovision",
      reservation: { ...reservation, provision_status: null },
      jobs: [],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "skip", reason: "nothing_to_remove" });
  });

  it("refuses when it is already deleted", () => {
    const plan = planAdminAction({
      action: "deprovision",
      reservation: { ...reservation, provision_status: "deprovisioned" },
      jobs: [],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "skip", reason: "already_removed" });
  });

  it("refuses while a deprovision job is active", () => {
    const plan = planAdminAction({
      action: "deprovision",
      reservation: { ...reservation, provision_status: "deprovisioning" },
      jobs: [job({ id: "job-dep", action: "deprovision", status: "queued" })],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "skip", reason: "already_active", jobId: "job-dep" });
  });

  it("does not treat a provision job as a block for deletion", () => {
    const plan = planAdminAction({
      action: "deprovision",
      reservation: { ...reservation, provision_status: "provisioned" },
      jobs: [job({ action: "provision", status: "succeeded" })],
      now: NOW,
    });
    expect(plan.kind).toBe("requeue");
  });

  it("refuses a double click inside the cooldown window", () => {
    const plan = planAdminAction({
      action: "deprovision",
      reservation: { ...reservation, provision_status: "provisioned" },
      jobs: [job({ action: "deprovision", status: "failed", created_at: secondsAgo(3) })],
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "skip", reason: "cooldown" });
  });
});
