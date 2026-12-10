import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callVmControl, resolveAuthMode } from "../../app/lib/vm-control";
import { resourceNamesFor } from "../../app/lib/vm/scheduling";

/**
 * ローカルのモック vm-control を実際に起動し、アプリ側クライアントとの
 * 契約（エンドポイント・レスポンス形・冪等性）を確認する。
 */

const PORT = 18781;
const BASE = `http://127.0.0.1:${PORT}`;
const MOCK = fileURLToPath(
  new URL("../../../../_src/test/mock-vm-control/server.js", import.meta.url)
);
const RESERVATION_ID = "abcdef12-3456-7890-abcd-ef1234567890";

let child: ChildProcess | null = null;

async function waitForHealth(timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/healthz`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("mock vm-control did not start");
}

describe("vm-control client contract (against the local mock)", () => {
  beforeAll(async () => {
    child = spawn(process.execPath, [MOCK], {
      env: { ...process.env, PORT: String(PORT), MOCK_DELAY_MS: "10", MOCK_FAIL_RATE: "0" },
      stdio: "ignore",
    });
    await waitForHealth();
  });

  afterAll(() => {
    child?.kill("SIGTERM");
  });

  it("uses no ID token for a localhost URL outside production", () => {
    expect(resolveAuthMode(BASE, "test", undefined)).toBe("none");
    expect(resolveAuthMode("https://rsp-vm-control.example.run.app", "test")).toBe("none");
    expect(resolveAuthMode("https://rsp-vm-control.example.run.app", "production")).toBe("id_token");
    expect(resolveAuthMode("https://rsp-vm-control.example.run.app", "production", "none")).toBe("none");
  });

  it("provisions and returns the canonical snake_case shape", async () => {
    const result = await callVmControl<{ vm_name: string; rdp_host: string; rdp_port: number }>(
      "/provision",
      { reservation_id: RESERVATION_ID },
      { url: BASE }
    );
    expect(result.vm_name).toBe(resourceNamesFor(RESERVATION_ID).vmName);
    expect(result.rdp_host).toBeTruthy();
    expect(result.rdp_port).toBe(3389);
  });

  it("is idempotent on a second provision", async () => {
    const result = await callVmControl<{ action: string; vm_name: string }>(
      "/provision",
      { reservation_id: RESERVATION_ID },
      { url: BASE }
    );
    expect(result.action).toBe("already_exists");
    expect(result.vm_name).toBe(resourceNamesFor(RESERVATION_ID).vmName);
  });

  it("lists labeled resources", async () => {
    const result = await callVmControl<{ vms: Array<{ name: string }> }>(
      "/rental-resources",
      undefined,
      { url: BASE }
    );
    expect(result.vms.map((v) => v.name)).toContain(
      resourceNamesFor(RESERVATION_ID).vmName
    );
  });

  it("deprovisions the reservation", async () => {
    const result = await callVmControl<{ action: string }>(
      "/deprovision",
      { reservation_id: RESERVATION_ID },
      { url: BASE }
    );
    expect(result.action).toBe("deprovisioned");

    const list = await callVmControl<{ vms: Array<{ name: string }> }>(
      "/rental-resources",
      undefined,
      { url: BASE }
    );
    expect(list.vms.map((v) => v.name)).not.toContain(
      resourceNamesFor(RESERVATION_ID).vmName
    );
  });

  it("cleans up orphan names idempotently", async () => {
    const result = await callVmControl<{ deleted: { vms: string[] } }>(
      "/cleanup",
      { vms: ["obs-rental-deadbeef"], disks: [], snapshots: [] },
      { url: BASE }
    );
    expect(result.deleted.vms).toEqual(["obs-rental-deadbeef"]);
  });

  it("throws VmControlError on a non-2xx response", async () => {
    await expect(callVmControl("/provision", {}, { url: BASE })).rejects.toThrow(
      /HTTP 400/
    );
  });
});
