import { describe, expect, it } from "vitest";
import {
  canTransitionJob,
  isActiveJobStatus,
  isTerminalJobStatus,
  normalizeJobStatus,
  retryDecision,
  selectStaleRunningJobs,
} from "../../app/lib/vm/job-status";
import {
  normalizeProvisionStatus,
  ownsVmResources,
  shouldSkipProvisionEnqueue,
} from "../../app/lib/vm/provision-status";

describe("job status vocabulary", () => {
  it("normalizes legacy values", () => {
    expect(normalizeJobStatus("pending")).toBe("queued");
    expect(normalizeJobStatus("error")).toBe("failed");
    expect(normalizeJobStatus("running")).toBe("running");
    expect(normalizeJobStatus("done")).toBeNull();
  });

  it("allows only the documented transitions", () => {
    expect(canTransitionJob("queued", "running")).toBe(true);
    expect(canTransitionJob("queued", "failed")).toBe(true);
    expect(canTransitionJob("running", "succeeded")).toBe(true);
    expect(canTransitionJob("running", "failed")).toBe(true);
    expect(canTransitionJob("running", "queued")).toBe(true); // stale lock reset
    expect(canTransitionJob("failed", "queued")).toBe(true); // retry
    expect(canTransitionJob("succeeded", "running")).toBe(false);
    expect(canTransitionJob("succeeded", "queued")).toBe(false);
    expect(canTransitionJob("queued", "succeeded")).toBe(false);
  });

  it("classifies active / terminal statuses", () => {
    expect(isActiveJobStatus("queued")).toBe(true);
    expect(isActiveJobStatus("running")).toBe(true);
    expect(isActiveJobStatus("failed")).toBe(false);
    expect(isTerminalJobStatus("succeeded")).toBe(true);
    expect(isTerminalJobStatus("failed")).toBe(true);
    expect(isTerminalJobStatus("running")).toBe(false);
  });
});

describe("retryDecision", () => {
  it("requeues until the attempt cap, then fails", () => {
    expect(retryDecision(0)).toBe("requeue");
    expect(retryDecision(1)).toBe("requeue");
    expect(retryDecision(2)).toBe("requeue");
    expect(retryDecision(3)).toBe("failed");
    expect(retryDecision(10)).toBe("failed");
  });

  it("honours a custom cap", () => {
    expect(retryDecision(1, 2)).toBe("requeue");
    expect(retryDecision(2, 2)).toBe("failed");
  });
});

describe("selectStaleRunningJobs", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const staleMs = 15 * 60 * 1000;

  it("returns running jobs whose lock is older than the threshold", () => {
    const jobs = [
      { id: "old", status: "running", locked_at: "2026-12-10T11:40:00Z" },
      { id: "fresh", status: "running", locked_at: "2026-12-10T11:55:00Z" },
      { id: "queued", status: "queued", locked_at: null },
      { id: "unlocked", status: "running", locked_at: null },
    ];
    const picked = selectStaleRunningJobs(jobs, now, staleMs).map((j) => j.id);
    expect(picked).toEqual(["old", "unlocked"]);
  });

  it("treats an unparsable lock timestamp as stale", () => {
    const jobs = [{ id: "broken", status: "running", locked_at: "not-a-date" }];
    expect(selectStaleRunningJobs(jobs, now, staleMs)).toHaveLength(1);
  });
});

describe("reservation provision status", () => {
  it("normalizes legacy reservation states", () => {
    expect(normalizeProvisionStatus("error")).toBe("failed");
    expect(normalizeProvisionStatus("stopping")).toBe("deprovisioning");
    expect(normalizeProvisionStatus("deleted")).toBe("deprovisioned");
    expect(normalizeProvisionStatus("running")).toBe("provisioned");
    expect(normalizeProvisionStatus("provisioned")).toBe("provisioned");
    expect(normalizeProvisionStatus(null)).toBeNull();
  });

  it("knows which states own VMs", () => {
    expect(ownsVmResources("queued")).toBe(true);
    expect(ownsVmResources("provisioning")).toBe(true);
    expect(ownsVmResources("provisioned")).toBe(true);
    expect(ownsVmResources("deprovisioning")).toBe(false);
    expect(ownsVmResources("deprovisioned")).toBe(false);
    expect(ownsVmResources("failed")).toBe(false);
  });

  it("skips enqueue from queued onwards", () => {
    (["queued", "provisioning", "provisioned", "deprovisioning"] as const).forEach(
      (s) => expect(shouldSkipProvisionEnqueue(s)).toBe(true)
    );
    (["failed", "deprovisioned", null] as const).forEach((s) =>
      expect(shouldSkipProvisionEnqueue(s)).toBe(false)
    );
    // 旧語彙の error は failed 扱い → 再投入できる
    expect(shouldSkipProvisionEnqueue("error")).toBe(false);
  });
});
