import { describe, expect, it } from "vitest";
import {
  LEGACY_VM_PLAN_KEY,
  VM_PLAN_KEY,
  isVmPlanKey,
  vmPlanKeysForQuery,
} from "../../app/lib/vm/plan";

describe("isVmPlanKey", () => {
  it("accepts the real srt_obs plan", () => {
    expect(isVmPlanKey("srt_obs")).toBe(true);
  });

  it("accepts the legacy windows_obs key for old rows", () => {
    expect(isVmPlanKey("windows_obs")).toBe(true);
  });

  it("rejects non-VM plans and empty values", () => {
    expect(isVmPlanKey("srt_only")).toBe(false);
    expect(isVmPlanKey("")).toBe(false);
    expect(isVmPlanKey(null)).toBe(false);
    expect(isVmPlanKey(undefined)).toBe(false);
  });

  it("exposes the constants used by queries", () => {
    expect(VM_PLAN_KEY).toBe("srt_obs");
    expect(LEGACY_VM_PLAN_KEY).toBe("windows_obs");
    expect(vmPlanKeysForQuery()).toEqual(["srt_obs", "windows_obs"]);
  });
});
