# Phase 1: VM 払い出し経路の一本化

RaceStreamPro の `srt_obs`（Windows OBS VM 付きプラン）の払い出しを、
「確定 → 払い出し → 終了 → 削除」まで 1 本の経路でつなぐための変更と適用手順。

このドキュメントはコード変更（PR）とセットで読む。実環境への適用はまだ行っていない。

---

## 1. 変更点

| # | 内容 | 主なファイル |
| --- | --- | --- |
| 1 | 旧 worker の削除 | `apps/web/worker/provisioner.mjs`、`compose.yaml` の worker、README |
| 2 | プラン判定を `srt_obs` に修正。確定時のジョブ投入を冪等化（`queued` 以降はスキップ） | `api/admin/reservations/[id]/vm-provision/route.ts`、`api/admin/reservations/[id]/route.ts` |
| 3 | cron → vm-control に Google の ID トークンを付与（ローカルはトークン無し） | `app/lib/vm-control.ts`、`api/cron/vm-provisioner/route.ts` |
| 4 | ジョブ status を `queued/running/succeeded/failed` に統一。`reservation_resources.resource_type` → `kind` | `_src/supabase/migration_vm_provision_phase1.sql` |
| 5 | 終了・キャンセル時の自動削除と、夜間の孤児リソース突合 | `api/cron/vm-provisioner/route.ts`、`api/cron/vm-reconcile/route.ts`、`apps/vm-control/server.js` |
| 6 | RDP パスワードを AES-256-GCM で暗号化（`data.password_enc`）。復号は本人・管理者の表示時のみ | `app/lib/vm/rdp-crypto.mjs`、`app/lib/vm/rdp.ts`、`scripts/migrate-rdp-secrets.mjs` |
| 7 | 純粋ロジックのユニットテスト（46 件）と CI への `npm test` 追加 | `apps/web/tests/vm/`、`.github/workflows/ci.yml` |

### 状態の語彙

- `provisioning_jobs.status`: `queued` → `running` → `succeeded` / `failed`。
  `failed` は最大試行回数（既定 3）まで `queued` に戻して再試行し、上限で確定。
  ロックが 15 分切れた `running` は cron が `queued` に戻す。
- `reservations.provision_status`: `null` → `queued` → `provisioning` → `provisioned` →
  `deprovisioning` → `deprovisioned` / `failed`。
  旧値（`running` / `ready` / `error` / `stopping` / `deleted`）は migration で正規化する。
- 予約の `provision_status` を書くのは `apps/web` の cron だけ。`rsp-vm-control` は GCP 操作のみを行う。

### 経路

```
予約 confirmed
  └─ (API) provisioning_jobs に provision を queued
       └─ Cloud Scheduler (5分) → /api/cron/vm-provisioner
            └─ ID トークン付き → rsp-vm-control /provision
                 └─ スナップショット → ディスク → VM（ラベル source=rsp-rental）
            └─ reservation_resources(kind=windows_obs, data.password_enc) と
               reservations(gcp_instance_name, provision_status=provisioned) を更新

終了時刻 + 猶予 / キャンセル
  └─ cron が provisioning_jobs に deprovision を queued
       └─ rsp-vm-control /deprovision → VM・ディスク・スナップショット削除

夜間
  └─ /api/cron/vm-reconcile → rsp-vm-control /rental-resources
       └─ 予約に対応しない obs-rental-* を /cleanup で削除
```

---

## 2. 適用順（migration）

Supabase の SQL Editor で **この順に** 実行する。どちらも冪等。

1. `_src/supabase/migration_vm_provision.sql`
   （未適用の環境のみ。既に適用済みなら何も起きない）
2. `_src/supabase/migration_vm_provision_phase1.sql`
   - 旧 CHECK を外す → 値を正規化する → 新しい CHECK を付ける、の順で動くので既存データは消えない。
   - `reservation_resources.resource_type` は `kind` にリネーム（両方ある環境は `kind` に寄せて旧列を削除）。
   - 同一予約 × action の active ジョブが複数ある場合は、新しい 1 本だけ残して他を `failed` にする。
   - 最後に status 別の件数を表示するので、実行結果を控える。

### ロールバック

migration は値を正規化する（`pending`→`queued` など）ため、旧コードに戻すと
`error` / `pending` を期待する箇所が動かない。ロールバックするなら
`migration_vm_provision_phase1.sql` の CHECK を外し、必要に応じて値を戻す。
実運用では「Web を旧リビジョンに戻す」より「前進修正」を推奨。

---

## 3. 環境変数

### rsp-web（Cloud Run）

| 変数 | 必須 | 内容 |
| --- | --- | --- |
| `VM_CONTROL_URL` | ○ | `rsp-vm-control` の URL。ID トークンの audience も兼ねる |
| `VM_CONTROL_AUTH` | – | `id_token` / `none`。未指定なら本番は id_token、localhost は none |
| `CRON_SECRET` | ○ | Scheduler からの Bearer トークン |
| `RDP_ENC_KEY` | ○ | 32 バイトの鍵（hex 64 文字 or base64）。Secret Manager `rdp-enc-key` |
| `OBS_VM_DEFAULT_PASSWORD` | – | ゴールデンイメージの RDP パスワード（暗号化して保存） |
| `VM_DEPROVISION_GRACE_MINUTES` | – | 終了後 VM を残す猶予（既定 15） |
| `VM_RECONCILE_MIN_AGE_MINUTES` | – | 突合で削除しない最低経過時間（既定 120） |
| `VM_JOB_MAX_ATTEMPTS` | – | ジョブの最大試行回数（既定 3） |

`.github/workflows/deploy-web.yml` に `RDP_ENC_KEY=rdp-enc-key:latest` を追加済み。
**マージ前に Secret Manager に `rdp-enc-key` を作らないと、Deploy Web が失敗する。**

```bash
# 鍵は 1 回だけ生成する（作り直すと既存の暗号文が復号できなくなる）
openssl rand -hex 32 | tr -d '\n' | \
  gcloud secrets create rdp-enc-key --data-file=- \
    --replication-policy=automatic --project livestreaming-430703
```

### rsp-vm-control

追加の環境変数は必須ではない。任意で `GCE_RDP_USERNAME`（既定 `obsadmin`）、
`GCE_REGION` / `GCE_SUBNETWORK`（既定は `GCE_ZONE` から導出）を設定できる。

---

## 4. IAM

`rsp-web` の実行サービスアカウントが `rsp-vm-control` を呼べるようにする
（`--no-allow-unauthenticated` のため `roles/run.invoker` が必要）。

```bash
gcloud run services add-iam-policy-binding rsp-vm-control \
  --member="serviceAccount:rsp-github-actions@livestreaming-430703.iam.gserviceaccount.com" \
  --role="roles/run.invoker" \
  --region=asia-northeast1 --project=livestreaming-430703
```

- ID トークンは Cloud Run のメタデータから取得するため、追加の鍵ファイルは不要。
- Scheduler → `rsp-web` は既存（`rsp-scheduler-invoker@`）のまま。
- 夜間突合ジョブ用に、同じ Scheduler サービスアカウントを使い回してよい。

---

## 5. デプロイ手順

1. **Secret 作成**: `rdp-enc-key`（上記）。既に値がある場合は作り直さない。
2. **IAM 付与**: `rsp-github-actions@` に `roles/run.invoker`（上記）。
3. **migration 適用**: `migration_vm_provision.sql` → `migration_vm_provision_phase1.sql`。
   - 適用直後は旧コードが `error` を書こうとして失敗しうるが、次の 2 で解消する。
4. **Deploy VM Control** を先に完了させる（`apps/vm-control` の変更）。
5. **Deploy Web** を完了させる（`apps/web` の変更）。
   - マージで両方が同時に走る場合、vm-control の完了を待ってから Web を再実行すると確実。
   - `deploy-web.yml` の Cloud Run タイムアウトを 60 秒 → 900 秒に変更した。
     VM 作成（スナップショット → ディスク → VM）が 60 秒を超えるため。
6. **Scheduler**: 既存の `/api/cron/vm-provisioner`（5 分）に加えて、夜間の突合ジョブを作る。

```bash
# 例: 毎日 04:30 JST
gcloud scheduler jobs create http rsp-vm-reconcile \
  --location=asia-northeast1 --schedule="30 4 * * *" --time-zone="Asia/Tokyo" \
  --uri="https://<rsp-web の URL>/api/cron/vm-reconcile" \
  --http-method=GET \
  --headers="Authorization=Bearer <CRON_SECRET>"
```

> `--headers` に秘密を直接書くため、実行履歴に残らない運用（Secret Manager 参照や
> 手元のシェル変数）に置き換えるのが望ましい。まずは dry-run で確認する:
> `curl -H "Authorization: Bearer $CRON_SECRET" "https://<rsp-web>/api/cron/vm-reconcile?dry_run=1"`

既存の `/api/cron/vm-provisioner` ジョブは、**attemptDeadline を 900 秒**に上げる
（既定の 180 秒だと VM 作成中に打ち切られ、Scheduler がリトライする）。

```bash
gcloud scheduler jobs update http <provisioner ジョブ名> \
  --location=asia-northeast1 --attempt-deadline=900s
```

---

## 6. 既存の平文 RDP パスワードの移行

対象は `reservation_resources.data.password`（kind=`windows_obs`）。
`obs_servers.rdp_password` がある環境は、同テーブルに `rdp_password_enc` 列を足してから実行する。

```bash
cd apps/web
NEXT_PUBLIC_SUPABASE_URL=... \
SUPABASE_SERVICE_ROLE_KEY=... \
RDP_ENC_KEY=... \
node scripts/migrate-rdp-secrets.mjs --dry-run   # 対象件数の確認

# 問題なければ --dry-run を外して実行
```

- 本番と同じ `RDP_ENC_KEY` を使う。違う鍵で暗号化すると復号できない。
- 冪等。`password` が無い行は触らない。実行後に `data.password` が残っていないことを確認する。
- 画面（予約詳細・管理画面）は `password_enc` を復号して表示する。復号に失敗した場合は
  「予約確認メールに記載」の案内にフォールバックする。

```sql
-- 残存確認
select count(*) from reservation_resources
where kind = 'windows_obs' and data ? 'password';
```

---

## 7. 実環境で残っている確認（未実施）

コードと migration は入るが、この環境から GCP / Supabase に触れないため以下は未確認。

- [ ] **スナップショットからの実 VM 作成**: `rsp-vm-control /provision` が
      ゴールデン VM `obsserver-win01` のスナップショットからディスク・VM を作れること。
      Cloud Run のタイムアウト（600 秒）に収まるか、スナップショット作成時間を含めて確認。
- [ ] **終了後の削除**: 終了時刻 + 15 分後に deprovision ジョブが積まれ、
      VM・ディスク・スナップショットが消えること。`source=rsp-rental` の残骸が 0 になること。
- [ ] **10 連続テスト**: 予約確定 → 払い出し → 終了 → 削除を 10 回連続で回し、
      ジョブの失敗・孤児・名前衝突（予約 ID 先頭 8 桁）が出ないこと。
- [ ] **スキーマダンプの取得**: `migration_vm_provision_phase1.sql` 適用後の
      `reservations` / `reservation_resources` / `provisioning_jobs` の定義をダンプして保管。
- [ ] RDP 接続（`.rdp` ファイル＋手順）で実際にログインできること（D2 の β 運用）。
- [ ] `rdp-enc-key` を設定した状態で、予約詳細・管理画面にパスワードが表示されること。

---

## 8. テスト

```bash
cd apps/web
npx tsc --noEmit
npm test        # vitest: プラン判定 / 状態遷移 / 暗号化 / 孤児判定 など 46 件
npm run build
```

ローカルで経路を通す場合:

```bash
node _src/test/mock-vm-control/server.js          # :8081
# apps/web/.env.local に VM_CONTROL_URL=http://localhost:8081
```
