#!/usr/bin/env node
/**
 * migrate-rdp-secrets.mjs
 *
 * 既存の平文 RDP パスワードを AES-256-GCM の暗号文（password_enc）へ移行する。
 *
 * 対象:
 *   - reservation_resources.data.password  （kind = windows_obs）
 *   - obs_servers.rdp_password             （テーブルと rdp_password_enc 列がある場合のみ）
 *
 * 使い方:
 *   cd apps/web
 *   NEXT_PUBLIC_SUPABASE_URL=... \
 *   SUPABASE_SERVICE_ROLE_KEY=... \
 *   RDP_ENC_KEY=... \
 *   node scripts/migrate-rdp-secrets.mjs --dry-run
 *   # 内容を確認してから --dry-run を外して実行
 *
 * 注意:
 *   - 先に migration_vm_provision_phase1.sql を適用しておくこと。
 *   - RDP_ENC_KEY は本番と同じ鍵（Secret Manager `rdp-enc-key` の値）を使う。
 *     違う鍵で暗号化すると復号できない。
 *   - 冪等。password が無い行は触らない。
 */

import { createClient } from "@supabase/supabase-js";
import { encryptSecret, parseKey } from "../app/lib/vm/rdp-crypto.mjs";

const DRY_RUN = process.argv.includes("--dry-run");

const SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
const RAW_KEY = process.env.RDP_ENC_KEY ?? "";

function fail(message) {
  console.error(`\n[error] ${message}\n`);
  process.exit(1);
}

if (!SUPABASE_URL) fail("NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL) is required");
if (!SUPABASE_KEY) fail("SUPABASE_SERVICE_ROLE_KEY is required");
if (!RAW_KEY) fail("RDP_ENC_KEY is required");

const key = parseKey(RAW_KEY);
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false },
});

async function migrateReservationResources() {
  const { data, error } = await supabase
    .from("reservation_resources")
    .select("id, reservation_id, kind, data")
    .eq("kind", "windows_obs");
  if (error) fail(`reservation_resources: ${error.message}`);

  const targets = (data ?? []).filter((row) => {
    const pw = row.data?.password;
    return typeof pw === "string" && pw.length > 0;
  });

  console.log(
    `reservation_resources: ${data?.length ?? 0} rows, ${targets.length} with plaintext password`
  );

  let migrated = 0;
  for (const row of targets) {
    const nextData = { ...(row.data ?? {}) };
    const plaintext = nextData.password;
    delete nextData.password;
    nextData.password_enc = encryptSecret(plaintext, key);

    if (DRY_RUN) {
      console.log(`  [dry-run] ${row.reservation_id} (${row.id}) would be encrypted`);
      migrated += 1;
      continue;
    }

    const { error: updateError } = await supabase
      .from("reservation_resources")
      .update({ data: nextData })
      .eq("id", row.id);
    if (updateError) {
      console.error(`  [fail] ${row.reservation_id}: ${updateError.message}`);
      continue;
    }
    migrated += 1;
  }
  return migrated;
}

async function migrateObsServers() {
  const { data, error } = await supabase
    .from("obs_servers")
    .select("id, rdp_password");
  if (error) {
    if (/relation .*obs_servers.* does not exist|schema cache/i.test(error.message)) {
      console.log("obs_servers: table not found — skipped");
      return 0;
    }
    if (/rdp_password/i.test(error.message)) {
      console.log("obs_servers: rdp_password column not found — skipped");
      return 0;
    }
    fail(`obs_servers: ${error.message}`);
  }

  const targets = (data ?? []).filter(
    (row) => typeof row.rdp_password === "string" && row.rdp_password.length > 0
  );
  console.log(`obs_servers: ${data?.length ?? 0} rows, ${targets.length} with plaintext password`);

  let migrated = 0;
  for (const row of targets) {
    if (DRY_RUN) {
      console.log(`  [dry-run] obs_servers ${row.id} would be encrypted`);
      migrated += 1;
      continue;
    }
    // rdp_password_enc 列が無い環境ではここで失敗する（手順書の ALTER を先に実行）
    const { error: updateError } = await supabase
      .from("obs_servers")
      .update({ rdp_password_enc: encryptSecret(row.rdp_password, key), rdp_password: null })
      .eq("id", row.id);
    if (updateError) {
      console.error(
        `  [fail] obs_servers ${row.id}: ${updateError.message}\n` +
          `         rdp_password_enc 列が無い場合は手順書の ALTER TABLE を先に実行してください。`
      );
      continue;
    }
    migrated += 1;
  }
  return migrated;
}

(async () => {
  console.log(`RDP secret migration ${DRY_RUN ? "(dry-run)" : ""}`);
  const a = await migrateReservationResources();
  const b = await migrateObsServers();
  console.log(`\ndone: ${a + b} row(s) ${DRY_RUN ? "would be migrated" : "migrated"}`);
  if (DRY_RUN) {
    console.log("Re-run without --dry-run to apply.");
  }
})().catch((e) => fail(e instanceof Error ? e.message : String(e)));
