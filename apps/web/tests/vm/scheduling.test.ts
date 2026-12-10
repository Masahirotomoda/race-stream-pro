import { describe, expect, it } from "vitest";
import {
  DEFAULT_DEPROVISION_GRACE_MINUTES,
  DEFAULT_ORPHAN_MIN_AGE_MINUTES,
  deprovisionReason,
  expectedActiveResourceNames,
  findOrphanResources,
  hasOrphans,
  isRentalResourceName,
  resourceNamesFor,
  selectDeprovisionDue,
  shouldEnqueueProvision,
  type ReservationForVm,
} from "../../app/lib/vm/scheduling";

const NOW = new Date("2026-12-10T12:00:00Z");

function reservation(patch: Partial<ReservationForVm> = {}): ReservationForVm {
  return {
    id: "11111111-2222-3333-4444-555555555555",
    status: "confirmed",
    plan_key: "srt_obs",
    end_at: "2026-12-10T14:00:00Z",
    provision_status: null,
    ...patch,
  };
}

describe("resourceNamesFor", () => {
  it("matches the vm-control naming rule", () => {
    expect(resourceNamesFor("11111111-2222-3333-4444-555555555555")).toEqual({
      vmName: "obs-rental-11111111",
      diskName: "obs-rental-disk-11111111",
      snapshotName: "obs-rental-snap-11111111",
    });
  });

  it("only treats obs-rental- names as rental resources", () => {
    expect(isRentalResourceName("obs-rental-abcd1234")).toBe(true);
    expect(isRentalResourceName("obsserver-win01")).toBe(false);
    expect(isRentalResourceName(null)).toBe(false);
  });
});

describe("shouldEnqueueProvision", () => {
  it("enqueues a confirmed future srt_obs reservation with no provision state", () => {
    expect(shouldEnqueueProvision(reservation(), NOW)).toBe(true);
  });

  it("refreshes a failed / deprovisioned reservation", () => {
    expect(shouldEnqueueProvision(reservation({ provision_status: "failed" }), NOW)).toBe(true);
    expect(shouldEnqueueProvision(reservation({ provision_status: "deprovisioned" }), NOW)).toBe(true);
  });

  it("skips when a job is already in flight or done", () => {
    (["queued", "provisioning", "provisioned", "deprovisioning"] as const).forEach((s) =>
      expect(shouldEnqueueProvision(reservation({ provision_status: s }), NOW)).toBe(false)
    );
  });

  it("skips non-VM plans, cancelled and already-finished reservations", () => {
    expect(shouldEnqueueProvision(reservation({ plan_key: "srt_only" }), NOW)).toBe(false);
    expect(shouldEnqueueProvision(reservation({ status: "cancelled" }), NOW)).toBe(false);
    expect(shouldEnqueueProvision(reservation({ end_at: "2026-12-10T11:00:00Z" }), NOW)).toBe(false);
  });

  it("keeps accepting the legacy windows_obs plan key", () => {
    expect(shouldEnqueueProvision(reservation({ plan_key: "windows_obs" }), NOW)).toBe(true);
  });
});

describe("deprovisionReason", () => {
  it("is null before the grace period expires", () => {
    const r = reservation({
      provision_status: "provisioned",
      end_at: "2026-12-10T11:50:00Z", // 10 分前
    });
    expect(deprovisionReason(r, NOW, DEFAULT_DEPROVISION_GRACE_MINUTES)).toBeNull();
  });

  it("returns ended once the grace period has passed", () => {
    const r = reservation({
      provision_status: "provisioned",
      end_at: "2026-12-10T11:40:00Z", // 20 分前
    });
    expect(deprovisionReason(r, NOW, DEFAULT_DEPROVISION_GRACE_MINUTES)).toBe("ended");
  });

  it("returns cancelled for cancelled reservations that may own a VM", () => {
    (["queued", "provisioning", "provisioned", "failed"] as const).forEach((s) => {
      expect(deprovisionReason(reservation({ status: "cancelled", provision_status: s }), NOW)).toBe(
        "cancelled"
      );
    });
  });

  it("is null when the VM is already gone", () => {
    expect(
      deprovisionReason(reservation({ status: "cancelled", provision_status: "deprovisioned" }), NOW)
    ).toBeNull();
    expect(
      deprovisionReason(reservation({ status: "confirmed", provision_status: "deprovisioning" }), NOW)
    ).toBeNull();
  });

  it("ignores other plans", () => {
    expect(
      deprovisionReason(
        reservation({ plan_key: "srt_only", status: "cancelled", provision_status: "provisioned" }),
        NOW
      )
    ).toBeNull();
  });
});

describe("selectDeprovisionDue", () => {
  it("picks ended and cancelled reservations only", () => {
    const rows = [
      reservation({ id: "a".repeat(8), provision_status: "provisioned", end_at: "2026-12-10T11:00:00Z" }),
      reservation({ id: "b".repeat(8), provision_status: "provisioned", end_at: "2026-12-10T13:00:00Z" }),
      reservation({ id: "c".repeat(8), status: "cancelled", provision_status: "provisioned" }),
      reservation({ id: "d".repeat(8), plan_key: "srt_only", status: "cancelled", provision_status: "provisioned" }),
    ];
    const picked = selectDeprovisionDue(rows, NOW);
    expect(picked.map((p) => p.reservation.id)).toEqual(["a".repeat(8), "c".repeat(8)]);
    expect(picked.map((p) => p.reason)).toEqual(["ended", "cancelled"]);
  });
});

describe("expectedActiveResourceNames", () => {
  it("keeps resources of active reservations", () => {
    const names = expectedActiveResourceNames(
      [reservation({ provision_status: "provisioning" })],
      NOW
    );
    expect(names.size).toBe(3);
    expect(names.has("obs-rental-11111111")).toBe(true);
  });

  it("keeps resources when only gcp_instance_name is set (legacy rows)", () => {
    const names = expectedActiveResourceNames(
      [reservation({ provision_status: null, gcp_instance_name: "obs-rental-11111111" })],
      NOW
    );
    expect(names.has("obs-rental-11111111")).toBe(true);
  });

  it("does not invent names for a fresh reservation with no VM yet", () => {
    expect(expectedActiveResourceNames([reservation()], NOW).size).toBe(0);
  });

  it("drops reservations past the grace period, cancelled, or already deprovisioning", () => {
    const names = expectedActiveResourceNames(
      [
        reservation({ id: "aaaaaaaa-0000-0000-0000-000000000000", provision_status: "provisioned", end_at: "2026-12-10T11:00:00Z" }),
        reservation({ id: "bbbbbbbb-0000-0000-0000-000000000000", status: "cancelled", provision_status: "provisioned" }),
        reservation({ id: "cccccccc-0000-0000-0000-000000000000", provision_status: "deprovisioning" }),
      ],
      NOW
    );
    expect(names.size).toBe(0);
  });
});

describe("findOrphanResources", () => {
  const old = "2026-12-10T08:00:00Z";
  const fresh = "2026-12-10T11:50:00Z";

  it("returns labeled resources with no matching reservation", () => {
    const plan = findOrphanResources(
      {
        vms: [{ name: "obs-rental-orphan01", creationTimestamp: old }],
        disks: [{ name: "obs-rental-disk-orphan01", creationTimestamp: old }],
        snapshots: [{ name: "obs-rental-snap-orphan01", creationTimestamp: old }],
      },
      new Set(),
      NOW,
      DEFAULT_ORPHAN_MIN_AGE_MINUTES
    );
    expect(plan).toEqual({
      vms: ["obs-rental-orphan01"],
      disks: ["obs-rental-disk-orphan01"],
      snapshots: ["obs-rental-snap-orphan01"],
    });
    expect(hasOrphans(plan)).toBe(true);
  });

  it("keeps expected resources, fresh resources, and non-rental names", () => {
    const plan = findOrphanResources(
      {
        vms: [
          { name: "obs-rental-11111111", creationTimestamp: old },
          { name: "obs-rental-young001", creationTimestamp: fresh },
          { name: "obsserver-win01", creationTimestamp: old },
          { name: "obs-rental-nodate00", creationTimestamp: null },
        ],
        disks: [],
        snapshots: [],
      },
      new Set(["obs-rental-11111111"]),
      NOW,
      DEFAULT_ORPHAN_MIN_AGE_MINUTES
    );
    expect(plan.vms).toEqual([]);
    expect(hasOrphans(plan)).toBe(false);
  });

  it("deletes a resource whose reservation is gone regardless of status column", () => {
    const plan = findOrphanResources(
      { vms: [{ name: "obs-rental-gone0001", creationTimestamp: old }], disks: [], snapshots: [] },
      new Set(["obs-rental-other000"]),
      NOW
    );
    expect(plan.vms).toEqual(["obs-rental-gone0001"]);
  });
});
