import http from "node:http";
import { DateTime } from "luxon";
import { createClient } from "@supabase/supabase-js";

function env(k, required = true) {
  const v = process.env[k];
  if (required && !v) throw new Error(`Missing env: ${k}`);
  return v ?? "";
}

const PORT            = process.env.PORT || 8080;
const TZ              = "Asia/Tokyo";
const PROJECT_ID      = env("GCP_PROJECT_ID");
const ZONE            = env("GCE_ZONE");
const REGION          = process.env.GCE_REGION || ZONE.split("-").slice(0, 2).join("-");
const SUBNETWORK      = process.env.GCE_SUBNETWORK || `regions/${REGION}/subnetworks/default`;
const GOLDEN_INSTANCE = env("GCE_INSTANCE_NAME");
const MACHINE_TYPE    = env("GCE_MACHINE_TYPE", false) || "n1-standard-4";
const SUPABASE_URL    = env("SUPABASE_URL", false);
const SUPABASE_KEY    = env("SUPABASE_SERVICE_ROLE_KEY", false);
const RENTAL_LABEL    = "rsp-rental";
const RDP_PORT        = 3389;
const RDP_USERNAME    = process.env.GCE_RDP_USERNAME || "obsadmin";

function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, null, 2));
}
async function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", c => (data += c));
    req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
  });
}

async function getAccessToken() {
  const res = await fetch(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" } }
  );
  const { access_token } = await res.json();
  return access_token;
}
async function computeRequest(path, method = "GET", body = null) {
  const token = await getAccessToken();
  const url = `https://compute.googleapis.com/compute/v1${path}`;
  const opts = { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  if (!res.ok) { const text = await res.text(); throw new Error(`Compute API ${method} ${path} → ${res.status}: ${text}`); }
  if (res.status === 204) return null;
  return res.json();
}

const instancePath = (inst, z = ZONE) => `/projects/${PROJECT_ID}/zones/${z}/instances/${inst}`;
const diskPath     = (disk, z = ZONE) => `/projects/${PROJECT_ID}/zones/${z}/disks/${disk}`;
const snapshotPath = (snap) => `/projects/${PROJECT_ID}/global/snapshots/${snap}`;

async function getInstance(name, zone = ZONE) { return computeRequest(instancePath(name, zone)); }
async function getInstanceStatus(name = GOLDEN_INSTANCE, zone = ZONE) { const d = await getInstance(name, zone); return d.status; }
async function startInstance(name = GOLDEN_INSTANCE, zone = ZONE) { return computeRequest(`${instancePath(name, zone)}/start`, "POST"); }
async function stopInstance(name = GOLDEN_INSTANCE, zone = ZONE) { return computeRequest(`${instancePath(name, zone)}/stop`, "POST"); }

async function exists(path) {
  try { await computeRequest(path); return true; }
  catch (e) { if (String(e.message).includes("404")) return false; throw e; }
}

async function waitForZoneOp(opName, timeoutMs = 300000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const op = await computeRequest(`/projects/${PROJECT_ID}/zones/${ZONE}/operations/${opName}`);
    if (op.status === "DONE") { if (op.error) throw new Error(JSON.stringify(op.error)); return op; }
    await new Promise(r => setTimeout(r, 5000));
  }
  throw new Error(`Operation ${opName} timed out`);
}
async function waitForGlobalOp(opName, timeoutMs = 300000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const op = await computeRequest(`/projects/${PROJECT_ID}/global/operations/${opName}`);
    if (op.status === "DONE") { if (op.error) throw new Error(JSON.stringify(op.error)); return op; }
    await new Promise(r => setTimeout(r, 5000));
  }
  throw new Error(`Global operation ${opName} timed out`);
}

async function createSnapshot(snapshotName) {
  if (await exists(snapshotPath(snapshotName))) {
    console.log(`[snapshot] already exists: ${snapshotName}`);
    return;
  }
  console.log(`[snapshot] creating ${snapshotName}`);
  const vm = await getInstance(GOLDEN_INSTANCE);
  const bootDiskName = vm.disks?.find(d => d.boot)?.source?.split("/").pop();
  if (!bootDiskName) throw new Error("Golden VM boot disk not found");
  const op = await computeRequest(
    `${diskPath(bootDiskName)}/createSnapshot`, "POST",
    { name: snapshotName, description: `RSP rental snapshot from ${GOLDEN_INSTANCE}`, labels: { source: RENTAL_LABEL } }
  );
  // createSnapshot はグローバル オペレーションを返す（ゾーンの operations を引くと404になる）
  await waitForGlobalOp(op.name);
  console.log(`[snapshot] done: ${snapshotName}`);
}

async function createDiskFromSnapshot(diskName, snapshotName) {
  if (await exists(diskPath(diskName))) {
    console.log(`[disk] already exists: ${diskName}`);
    return;
  }
  console.log(`[disk] creating ${diskName}`);
  const op = await computeRequest(`/projects/${PROJECT_ID}/zones/${ZONE}/disks`, "POST", {
    name: diskName,
    sourceSnapshot: `projects/${PROJECT_ID}/global/snapshots/${snapshotName}`,
    type: `zones/${ZONE}/diskTypes/pd-balanced`,
    labels: { source: RENTAL_LABEL },
  });
  await waitForZoneOp(op.name);
  console.log(`[disk] done: ${diskName}`);
}

async function createVmFromDisk(vmName, diskName) {
  console.log(`[vm] creating ${vmName}`);
  const op = await computeRequest(`/projects/${PROJECT_ID}/zones/${ZONE}/instances`, "POST", {
    name: vmName,
    machineType: `zones/${ZONE}/machineTypes/${MACHINE_TYPE}`,
    disks: [{ boot: true, autoDelete: false, source: `projects/${PROJECT_ID}/zones/${ZONE}/disks/${diskName}` }],
    networkInterfaces: [{ subnetwork: SUBNETWORK, accessConfigs: [{ type: "ONE_TO_ONE_NAT", name: "External NAT" }] }],
    labels: { source: RENTAL_LABEL },
    tags: { items: ["obs-server", "rdp-access"] },
    serviceAccounts: [{ email: "default", scopes: ["https://www.googleapis.com/auth/cloud-platform"] }],
  });
  await waitForZoneOp(op.name);
  const vm = await getInstance(vmName);
  const ip = vm.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP ?? null;
  console.log(`[vm] done: ${vmName} ip=${ip}`);
  return { vmName, ip };
}

async function deleteVm(vmName) {
  if (vmName === GOLDEN_INSTANCE) throw new Error(`refusing to delete the golden instance: ${vmName}`);
  console.log(`[deprovision] deleting VM ${vmName}`);
  try { const op = await computeRequest(instancePath(vmName), "DELETE"); if (op) await waitForZoneOp(op.name); }
  catch (e) { if (!String(e.message).includes("404")) throw e; console.log(`[deprovision] VM ${vmName} already gone`); }
}
async function deleteDisk(diskName) {
  console.log(`[deprovision] deleting disk ${diskName}`);
  try { const op = await computeRequest(diskPath(diskName), "DELETE"); if (op) await waitForZoneOp(op.name); }
  catch (e) { if (!String(e.message).includes("404")) throw e; console.log(`[deprovision] disk ${diskName} already gone`); }
}
async function deleteSnapshot(snapshotName) {
  console.log(`[deprovision] deleting snapshot ${snapshotName}`);
  try { const op = await computeRequest(snapshotPath(snapshotName), "DELETE"); if (op) await waitForGlobalOp(op.name); }
  catch (e) { if (!String(e.message).includes("404")) throw e; console.log(`[deprovision] snapshot ${snapshotName} already gone`); }
}

/** Compute API の list をページングして全部取る。 */
async function listAll(path) {
  const items = [];
  let pageToken = null;
  do {
    const sep = path.includes("?") ? "&" : "?";
    const url = `${path}${sep}maxResults=500${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const data = await computeRequest(url);
    const raw = data.items ?? {};
    // global list は配列、aggregatedList は zone → { instances: [...] } のマップ
    const groups = Array.isArray(raw) ? [raw] : Object.values(raw);
    for (const group of groups) {
      if (Array.isArray(group)) {
        items.push(...group);
      } else if (group && typeof group === "object") {
        if ("name" in group) items.push(group);
        for (const nested of Object.values(group)) {
          if (Array.isArray(nested)) items.push(...nested);
        }
      }
    }
    pageToken = data.nextPageToken ?? null;
  } while (pageToken);
  return items;
}

const RENTAL_FILTER = `labels.source%3D${encodeURIComponent(RENTAL_LABEL)}`;

async function listRentalResources() {
  const instances = await listAll(`/projects/${PROJECT_ID}/aggregated/instances?filter=${RENTAL_FILTER}`);
  const disks = await listAll(`/projects/${PROJECT_ID}/aggregated/disks?filter=${RENTAL_FILTER}`);
  const snapshots = await listAll(`/projects/${PROJECT_ID}/global/snapshots?filter=${RENTAL_FILTER}`);

  const vms = instances
    .filter((i) => i.labels?.source === RENTAL_LABEL)
    .map((i) => ({
      name: i.name,
      zone: (i.zone ?? "").split("/").pop() ?? ZONE,
      status: i.status,
      creationTimestamp: i.creationTimestamp ?? null,
      ip: i.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP ?? null,
    }));
  const diskList = disks
    .filter((d) => d.labels?.source === RENTAL_LABEL)
    .map((d) => ({ name: d.name, zone: (d.zone ?? "").split("/").pop() ?? ZONE, creationTimestamp: d.creationTimestamp ?? null }));
  const snapshotList = snapshots
    .filter((s) => s.labels?.source === RENTAL_LABEL)
    .map((s) => ({ name: s.name, creationTimestamp: s.creationTimestamp ?? null }));

  return { vms, disks: diskList, snapshots: snapshotList };
}

function getSupabase() {
  if (!SUPABASE_URL || !SUPABASE_KEY) return null;
  return createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false } });
}
async function shouldRunByReservations(nowJst) {
  const sb = getSupabase();
  if (!sb) return { shouldRun: false, reason: "supabase_not_configured" };
  const startUpper = nowJst.plus({ minutes: 5 }).toISO();
  const endLower   = nowJst.minus({ minutes: 1 }).toISO();
  const { data, error } = await sb.from("reservations")
    .select("id,start_at,end_at,status,plan_key,provision_status")
    .eq("status", "confirmed").is("provision_status", null)
    .lte("start_at", startUpper).gte("end_at", endLower)
    .order("start_at", { ascending: true }).limit(1);
  if (error) return { shouldRun: false, reason: "supabase_error", error };
  return { shouldRun: (data?.length ?? 0) > 0, reservation: data?.[0] ?? null };
}

/**
 * 予約 ID からリソース名を決める。apps/web の resourceNamesFor() と
 * 同一規則。片方だけ変えないこと。
 */
function resourceNames(reservationId) {
  const short = String(reservationId).replace(/-/g, "").slice(0, 8).toLowerCase();
  return { vmName: `obs-rental-${short}`, diskName: `obs-rental-disk-${short}`, snapshotName: `obs-rental-snap-${short}` };
}

async function provisionReservation(reservationId) {
  const { vmName, diskName, snapshotName } = resourceNames(reservationId);

  if (await exists(instancePath(vmName))) {
    let vm = await getInstance(vmName);
    // 停止済みのまま残っている場合は起動しておく
    if (vm.status !== "RUNNING") {
      await startInstance(vmName);
      for (let i = 0; i < 18; i += 1) {
        await new Promise((r) => setTimeout(r, 5000));
        vm = await getInstance(vmName);
        if (vm.status === "RUNNING") break;
      }
    }
    const ip = vm.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP ?? null;
    return { action: "already_exists", vm_name: vmName, zone: ZONE, ip, rdp_host: ip, rdp_port: RDP_PORT, status: vm.status };
  }

  await createSnapshot(snapshotName);
  await createDiskFromSnapshot(diskName, snapshotName);
  const { ip } = await createVmFromDisk(vmName, diskName);
  return { action: "provisioned", vm_name: vmName, zone: ZONE, ip, rdp_host: ip, rdp_port: RDP_PORT, status: "RUNNING" };
}

async function deprovisionReservation(names) {
  await deleteVm(names.vmName);
  await deleteDisk(names.diskName);
  await deleteSnapshot(names.snapshotName);
  return { action: "deprovisioned", vm_name: names.vmName, disk_name: names.diskName, snapshot_name: names.snapshotName };
}

process.on("uncaughtException",  e => console.error("[uncaughtException]",  e));
process.on("unhandledRejection", e => console.error("[unhandledRejection]", e));
console.log("[boot]", { PROJECT_ID, ZONE, REGION, GOLDEN_INSTANCE, MACHINE_TYPE, supabase: !!SUPABASE_URL });

http.createServer(async (req, res) => {
  const { method, url } = req;
  console.log(`[req] ${method} ${url}`);
  try {
    // NOTE: Cloud Run の前段は "/healthz" を横取りして Google の 404 を返すため、
    // 監視・CI からは "/health" を使う（"/healthz" は互換のため残す）
    if (url === "/health" || url === "/healthz") return json(res, 200, { ok: true });

    if (method === "GET" && url === "/status") {
      const status = await getInstanceStatus();
      return json(res, 200, { ok: true, status, instance: GOLDEN_INSTANCE });
    }
    if (method === "POST" && url === "/start") {
      const before = await getInstanceStatus();
      if (before === "RUNNING") return json(res, 200, { ok: true, action: "noop", status: before });
      await startInstance(); return json(res, 200, { ok: true, action: "start", statusBefore: before });
    }
    if (method === "POST" && url === "/stop") {
      const before = await getInstanceStatus();
      if (before !== "RUNNING") return json(res, 200, { ok: true, action: "noop", status: before });
      await stopInstance(); return json(res, 200, { ok: true, action: "stop", statusBefore: before });
    }
    if (method === "POST" && url === "/tick") {
      const nowJst = DateTime.now().setZone(TZ);
      const desired = await shouldRunByReservations(nowJst);
      const statusBefore = await getInstanceStatus();
      let action = "noop";
      if (desired.shouldRun && statusBefore !== "RUNNING") { await startInstance(); action = "start"; }
      else if (!desired.shouldRun && statusBefore === "RUNNING") { await stopInstance(); action = "stop"; }
      return json(res, 200, { ok: true, nowJst: nowJst.toISO(), desired, statusBefore, action });
    }

    /**
     * POST /provision { reservation_id }
     * スナップショット→ディスク→VM を作る。冪等（既にあれば再利用）。
     * 予約の状態更新は呼び出し元（apps/web cron）が行う。
     */
    if (method === "POST" && url === "/provision") {
      const { reservation_id } = await readBody(req);
      if (!reservation_id) return json(res, 400, { ok: false, error: "reservation_id required" });
      const result = await provisionReservation(reservation_id);
      return json(res, 200, { ok: true, reservation_id, rdp_username: RDP_USERNAME, ...result });
    }

    /**
     * POST /deprovision { reservation_id, vm_name?, disk_name?, snapshot_name? }
     * VM→ディスク→スナップショットの順に消す。存在しないものは無視（冪等）。
     */
    if (method === "POST" && url === "/deprovision") {
      const body = await readBody(req);
      if (!body.reservation_id) return json(res, 400, { ok: false, error: "reservation_id required" });
      const names = resourceNames(body.reservation_id);
      const result = await deprovisionReservation({
        vmName: body.vm_name || names.vmName,
        diskName: body.disk_name || names.diskName,
        snapshotName: body.snapshot_name || names.snapshotName,
      });
      return json(res, 200, { ok: true, reservation_id: body.reservation_id, ...result });
    }

    /**
     * GET /rental-resources
     * ラベル source=rsp-rental の VM / ディスク / スナップショット一覧。
     * apps/web の夜間突合（/api/cron/vm-reconcile）が使う。
     */
    if (method === "GET" && url === "/rental-resources") {
      const resources = await listRentalResources();
      return json(res, 200, { ok: true, ...resources });
    }

    /**
     * POST /cleanup { vms: [], disks: [], snapshots: [] }
     * 突合で孤児と判定されたリソースを削除する。個別の失敗は errors に返す。
     */
    if (method === "POST" && url === "/cleanup") {
      const body = await readBody(req);
      const deleted = { vms: [], disks: [], snapshots: [] };
      const errors = [];
      for (const name of body.vms ?? []) {
        try { await deleteVm(name); deleted.vms.push(name); }
        catch (e) { errors.push({ type: "vm", name, error: String(e?.message || e) }); }
      }
      for (const name of body.disks ?? []) {
        try { await deleteDisk(name); deleted.disks.push(name); }
        catch (e) { errors.push({ type: "disk", name, error: String(e?.message || e) }); }
      }
      for (const name of body.snapshots ?? []) {
        try { await deleteSnapshot(name); deleted.snapshots.push(name); }
        catch (e) { errors.push({ type: "snapshot", name, error: String(e?.message || e) }); }
      }
      return json(res, 200, { ok: errors.length === 0, deleted, errors });
    }

    return json(res, 404, { ok: false, message: "not_found" });
  } catch (e) {
    console.error("[error]", e);
    return json(res, 500, { ok: false, error: String(e?.message || e) });
  }
}).listen(Number(PORT), "0.0.0.0", () => { console.log(`[listening] ${PORT}`); });
