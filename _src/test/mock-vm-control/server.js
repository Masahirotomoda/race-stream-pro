#!/usr/bin/env node
/**
 * mock-vm-control/server.js
 * GCP Compute API を叩かないローカル確認用モックサーバー
 * Port: 8081
 *
 * 使い方:
 *   node _src/test/mock-vm-control/server.js
 *
 * 環境変数:
 *   PORT=8081          (デフォルト)
 *   MOCK_DELAY_MS=500  (擬似遅延 ms)
 *   MOCK_FAIL_RATE=0   (0.0〜1.0 でエラー率を設定)
 *
 * 本物の apps/vm-control/server.js と同じレスポンス形（snake_case）を返す。
 */

import http from "node:http";

const PORT = parseInt(process.env.PORT ?? "8081", 10);
const MOCK_DELAY_MS = parseInt(process.env.MOCK_DELAY_MS ?? "500", 10);
const MOCK_FAIL_RATE = parseFloat(process.env.MOCK_FAIL_RATE ?? "0");

/** インメモリ VM 管理マップ: reservation_id → vm情報 */
const vmStore = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function maybeError() {
  return MOCK_FAIL_RATE > 0 && Math.random() < MOCK_FAIL_RATE;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJSON(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
  });
  res.end(json);
}

function resourceNames(reservationId) {
  const short = String(reservationId).replace(/-/g, "").slice(0, 8).toLowerCase();
  return {
    vmName: `obs-rental-${short}`,
    diskName: `obs-rental-disk-${short}`,
    snapshotName: `obs-rental-snap-${short}`,
  };
}

async function handleProvision(req, res) {
  const body = await readBody(req);
  const { reservation_id } = body;

  if (!reservation_id) {
    return sendJSON(res, 400, { error: "reservation_id is required" });
  }

  await sleep(MOCK_DELAY_MS);

  if (maybeError()) {
    return sendJSON(res, 500, { error: "Mock: GCP API error (simulated)" });
  }

  const { vmName } = resourceNames(reservation_id);
  const rdpHost = "10.0.0.100";

  const existing = vmStore.get(reservation_id);
  if (existing) {
    return sendJSON(res, 200, {
      ok: true,
      reservation_id,
      action: "already_exists",
      vm_name: existing.vm_name,
      ip: existing.rdp_host,
      rdp_host: existing.rdp_host,
      rdp_port: 3389,
      status: "RUNNING",
    });
  }

  vmStore.set(reservation_id, {
    vm_name: vmName,
    rdp_host: rdpHost,
    rdp_port: 3389,
    status: "RUNNING",
    creationTimestamp: new Date().toISOString(),
  });
  console.log(`[provision] ✅ ${vmName} created for reservation ${reservation_id}`);

  return sendJSON(res, 200, {
    ok: true,
    reservation_id,
    action: "provisioned",
    vm_name: vmName,
    ip: rdpHost,
    rdp_host: rdpHost,
    rdp_port: 3389,
    status: "RUNNING",
  });
}

async function handleDeprovision(req, res) {
  const body = await readBody(req);
  const { reservation_id } = body;

  if (!reservation_id) {
    return sendJSON(res, 400, { error: "reservation_id is required" });
  }

  await sleep(MOCK_DELAY_MS);

  if (maybeError()) {
    return sendJSON(res, 500, { error: "Mock: GCP delete error (simulated)" });
  }

  const names = resourceNames(reservation_id);
  const vm = vmStore.get(reservation_id);
  if (!vm) {
    console.log(`[deprovision] ⚠️  No VM found for ${reservation_id} (already deleted?)`);
    return sendJSON(res, 200, {
      ok: true,
      reservation_id,
      action: "deprovisioned",
      vm_name: names.vmName,
      disk_name: names.diskName,
      snapshot_name: names.snapshotName,
    });
  }

  vmStore.delete(reservation_id);
  console.log(`[deprovision] ✅ ${vm.vm_name} deleted for reservation ${reservation_id}`);

  return sendJSON(res, 200, {
    ok: true,
    reservation_id,
    action: "deprovisioned",
    vm_name: vm.vm_name,
    disk_name: names.diskName,
    snapshot_name: names.snapshotName,
  });
}

function handleHealthz(_req, res) {
  sendJSON(res, 200, { status: "ok", vms: vmStore.size });
}

function handleRentalResources(_req, res) {
  const vms = [...vmStore.values()].map((vm) => ({
    name: vm.vm_name,
    status: vm.status,
    creationTimestamp: vm.creationTimestamp,
    ip: vm.rdp_host,
  }));
  sendJSON(res, 200, { ok: true, vms, disks: [], snapshots: [] });
}

async function handleCleanup(req, res) {
  const body = await readBody(req);
  const deleted = { vms: [], disks: [], snapshots: [] };
  for (const name of body.vms ?? []) {
    for (const [reservationId, vm] of vmStore.entries()) {
      if (vm.vm_name === name) vmStore.delete(reservationId);
    }
    deleted.vms.push(name);
  }
  sendJSON(res, 200, { ok: true, deleted, errors: [] });
}

function handleMockVms(_req, res) {
  sendJSON(res, 200, { vms: Object.fromEntries(vmStore.entries()) });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  try {
    if (req.method === "POST" && url.pathname === "/provision") {
      return await handleProvision(req, res);
    }
    if (req.method === "POST" && url.pathname === "/deprovision") {
      return await handleDeprovision(req, res);
    }
    if (req.method === "GET" && url.pathname === "/rental-resources") {
      return handleRentalResources(req, res);
    }
    if (req.method === "POST" && url.pathname === "/cleanup") {
      return await handleCleanup(req, res);
    }
    if (req.method === "GET" && url.pathname === "/healthz") {
      return handleHealthz(req, res);
    }
    if (req.method === "GET" && url.pathname === "/mock/vms") {
      return handleMockVms(req, res);
    }

    sendJSON(res, 404, { error: "Not found", path: url.pathname });
  } catch (err) {
    console.error("[error]", err);
    sendJSON(res, 500, { error: String(err) });
  }
});

server.listen(PORT, () => {
  console.log(`[mock-vm-control] listening on http://localhost:${PORT} (delay=${MOCK_DELAY_MS}ms, fail=${MOCK_FAIL_RATE})`);
});
