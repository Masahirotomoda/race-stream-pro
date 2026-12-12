import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_PROVISION_ATTEMPTS,
  buildVmStatusView,
  canDeleteVm,
  canRetryProvision,
} from "../../app/lib/vm/status-view";

const NOW = new Date("2026-12-11T10:10:00Z");
const MINUTE = 60_000;

function minutesAgo(n: number): string {
  return new Date(NOW.getTime() - n * MINUTE).toISOString();
}

describe("buildVmStatusView", () => {
  it("shows the RDP panel when provisioned with an address", () => {
    const view = buildVmStatusView({
      provisionStatus: "provisioned",
      jobStatus: "succeeded",
      jobAttempts: 1,
      jobCreatedAt: minutesAgo(30),
      jobError: null,
      isAdmin: false,
      hasRdp: true,
      now: NOW,
    });
    expect(view.kind).toBe("ready");
    expect(view.elapsedMinutes).toBeNull();
    expect(view.autoRefresh).toBe(false);
  });

  it("shows elapsed time and a remaining estimate while queued", () => {
    const view = buildVmStatusView({
      provisionStatus: "queued",
      jobStatus: "queued",
      jobAttempts: 0,
      jobCreatedAt: minutesAgo(2),
      jobError: null,
      isAdmin: false,
      hasRdp: false,
      now: NOW,
    });
    expect(view.kind).toBe("preparing");
    expect(view.elapsedMinutes).toBe(2);
    expect(view.estimatedRemainingMinutes).toBe(3);
    expect(view.autoRefresh).toBe(true);
  });

  it("shows elapsed time while the job is running", () => {
    const view = buildVmStatusView({
      provisionStatus: "provisioning",
      jobStatus: "running",
      jobAttempts: 1,
      jobCreatedAt: minutesAgo(7),
      jobError: null,
      isAdmin: false,
      hasRdp: false,
      now: NOW,
    });
    expect(view.kind).toBe("starting");
    expect(view.elapsedMinutes).toBe(7);
    // 目安を超えているので残り時間は出さない
    expect(view.estimatedRemainingMinutes).toBeNull();
  });

  it("tells the user to retry automatically while attempts remain", () => {
    const view = buildVmStatusView({
      provisionStatus: "failed",
      jobStatus: "failed",
      jobAttempts: 1,
      jobCreatedAt: minutesAgo(3),
      jobError: "SERVICE_ACCOUNT_ACCESS_DENIED",
      isAdmin: false,
      hasRdp: false,
      now: NOW,
    });
    expect(view.kind).toBe("retrying");
    expect(view.attempts).toBe(1);
    expect(view.maxAttempts).toBe(DEFAULT_MAX_PROVISION_ATTEMPTS);
  });

  it("switches to the support message once retries are exhausted", () => {
    const view = buildVmStatusView({
      provisionStatus: "failed",
      jobStatus: "failed",
      jobAttempts: DEFAULT_MAX_PROVISION_ATTEMPTS,
      jobCreatedAt: minutesAgo(20),
      jobError: "quota exceeded",
      isAdmin: false,
      hasRdp: false,
      now: NOW,
    });
    expect(view.kind).toBe("failed");
    expect(view.attempts).toBe(3);
    expect(view.autoRefresh).toBe(false);
    // 利用者にはエラー詳細を渡さない
    expect(view.showAdminDetail).toBe(false);
    expect(view.adminDetail).toBeNull();
  });

  it("shows last_error to admins only", () => {
    const view = buildVmStatusView({
      provisionStatus: "failed",
      jobStatus: "failed",
      jobAttempts: 3,
      jobCreatedAt: minutesAgo(20),
      jobError: "quota exceeded",
      isAdmin: true,
      hasRdp: false,
      now: NOW,
    });
    expect(view.showAdminDetail).toBe(true);
    expect(view.adminDetail).toBe("quota exceeded");
  });

  it("handles deprovisioning and deprovisioned", () => {
    const removing = buildVmStatusView({
      provisionStatus: "deprovisioning",
      jobStatus: "running",
      jobAttempts: 1,
      jobCreatedAt: minutesAgo(1),
      jobError: null,
      isAdmin: false,
      hasRdp: false,
      now: NOW,
    });
    expect(removing.kind).toBe("finalizing");

    const removed = buildVmStatusView({
      provisionStatus: "deprovisioned",
      jobStatus: "succeeded",
      jobAttempts: 1,
      jobCreatedAt: minutesAgo(60),
      jobError: null,
      isAdmin: false,
      hasRdp: false,
      now: NOW,
    });
    expect(removed.kind).toBe("removed");
  });

  it("falls back to 'not assigned' when nothing has been queued", () => {
    const view = buildVmStatusView({
      provisionStatus: null,
      jobStatus: null,
      jobAttempts: 0,
      jobCreatedAt: null,
      jobError: null,
      isAdmin: false,
      hasRdp: false,
      now: NOW,
    });
    expect(view.kind).toBe("not-assigned");
    expect(view.elapsedMinutes).toBeNull();
    expect(view.estimatedRemainingMinutes).toBeNull();
  });

  it("keeps elapsed time at zero when the clock runs behind", () => {
    const view = buildVmStatusView({
      provisionStatus: "queued",
      jobStatus: "queued",
      jobAttempts: 0,
      jobCreatedAt: new Date(NOW.getTime() + 5 * MINUTE).toISOString(),
      jobError: null,
      isAdmin: false,
      hasRdp: false,
      now: NOW,
    });
    expect(view.elapsedMinutes).toBe(0);
  });
});

describe("canRetryProvision", () => {
  it("allows retry only when nothing is active and the VM is not provisioned", () => {
    expect(canRetryProvision({ provisionStatus: "failed", activeJob: false })).toBe(true);
    expect(canRetryProvision({ provisionStatus: null, activeJob: false })).toBe(true);
    expect(canRetryProvision({ provisionStatus: "failed", activeJob: true })).toBe(false);
    expect(canRetryProvision({ provisionStatus: "provisioned", activeJob: false })).toBe(false);
    expect(canRetryProvision({ provisionStatus: "deprovisioning", activeJob: false })).toBe(false);
  });
});

describe("canDeleteVm", () => {
  it("allows deletion only when something exists and nothing is running", () => {
    expect(canDeleteVm({ provisionStatus: "provisioned", activeJob: false })).toBe(true);
    expect(canDeleteVm({ provisionStatus: "failed", activeJob: false })).toBe(true);
    expect(canDeleteVm({ provisionStatus: null, activeJob: false })).toBe(false);
    expect(canDeleteVm({ provisionStatus: "deprovisioned", activeJob: false })).toBe(false);
    expect(canDeleteVm({ provisionStatus: "provisioned", activeJob: true })).toBe(false);
  });
});
