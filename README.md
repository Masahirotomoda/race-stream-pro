# RaceStreamPro

マルチカメラ SRT 配信のレンタルサービス。予約した時間枠に合わせて SRT 接続情報（streamid / passphrase）を発行し、
`srt_obs` プランでは配信用の Windows OBS VM も貸し出す。本番は https://rsp.beql.jp で稼働している。

## サービス概要

- ユーザーは Supabase Auth でログインし、プラン（`srt_only` / `srt_obs`）と時間枠を予約する。
- 予約が確定すると、カメラ台数分の SRT 接続情報を発行し、Resend でメール送信する。
- 配信は自前の MediaMTX（GCE）で受ける。MediaMTX は SRT 接続時に HTTP 認証で
  `apps/web` の `/api/mediamtx-auth` に問い合わせ、予約とパスフレーズを照合する。
- `srt_obs` の予約では、開始に合わせてゴールデンイメージのスナップショットから GCE の Windows OBS VM を作成し、
  終了後（およびキャンセル時）に VM・ディスク・スナップショットを削除する。
- β ユーザーは `profiles.beta_approved` で制御している。

## システム構成

| レイヤー | 実装 | 稼働場所 |
| --- | --- | --- |
| Web / API | Next.js 15（App Router, `apps/web`） | Cloud Run `rsp-web`（asia-northeast1） |
| DB / Auth | Supabase（Postgres + Auth） | Supabase マネージド |
| VM 払い出し制御 | `apps/vm-control`（Node の素の HTTP、GCP Compute API を操作） | Cloud Run `rsp-vm-control`（`--no-allow-unauthenticated`） |
| 払い出しジョブ実行 | Cloud Scheduler → `apps/web/app/api/cron/vm-provisioner` | Cloud Run `rsp-web` |
| 孤児リソース突合 | Cloud Scheduler（夜間）→ `apps/web/app/api/cron/vm-reconcile` | Cloud Run `rsp-web` |
| 配信 | MediaMTX（`srt.beql.jp:20000`、HTTP 認証） | GCE `mcpsrt-01` |
| メール | Resend（`beql.jp`、SPF / DKIM 設定済み） | Resend |
| GCP プロジェクト | `livestreaming-430703`（ゾーン `asia-northeast1-c`） | GCP |

```
ブラウザ ── HTTPS ──> rsp-web (Next.js)
                        │  ├─ Supabase（予約 / 認証 / 払い出しジョブ）
                        │  ├─ Resend（SRT 情報メール）
                        │  └─ rsp-vm-control（Bearer 認証）──> GCE Windows OBS VM
Cloud Scheduler ──> rsp-web /api/cron/vm-provisioner ──> rsp-vm-control
OBS / Larix ── SRT ──> MediaMTX ── HTTP 認証 ──> rsp-web /api/mediamtx-auth
```

### ディレクトリ構成

```
apps/web/          Next.js アプリ（画面 + API Route Handlers）
apps/web/app/lib/vm/  払い出しの純粋ロジック（プラン判定・状態遷移・暗号化・孤児判定）
apps/web/app/lib/srt/ SRT パス名の生成・解析と認証の索引引き
apps/web/app/lib/i18n/ 画面・メールの文言（ja / en / de / fr）
apps/web/tests/       ユニットテスト（vitest）
apps/vm-control/   GCP Compute API を操作する Cloud Run サービス
_src/supabase/     Supabase のマイグレーション SQL
_src/test/         モックの vm-control（ローカル確認用）
docs/              運用手順書（Phase 1 の migration / IAM / デプロイ、Phase 2 の SRT 索引と画面）
.github/workflows/ デプロイ（deploy-web / deploy-vm-control）と CI
```

### VM 払い出しの経路（1 本）

**払い出し・削除の正となる経路は `Cloud Scheduler → /api/cron/vm-provisioner → rsp-vm-control → GCE` の 1 本だけ。**

- 予約が `confirmed` になると `provisioning_jobs` に `provision` ジョブが入る（`queued`）。
- cron（5 分おき）がジョブを `running` → `succeeded` / `failed` に進める。予約の `provision_status` を
  書くのはこの cron だけで、`rsp-vm-control` は GCP の作成・削除に専念する。
- 終了時刻＋猶予を過ぎた予約、またはキャンセルされた予約は cron が `deprovision` ジョブを積む。
- 夜間の `/api/cron/vm-reconcile` がラベル `source=rsp-rental` の GCE リソースを棚卸しし、
  対応する予約が無いものを削除する。
- 旧 worker（`apps/web/worker/provisioner.mjs`）は Phase 1 で削除した。新しい挙動は
  `apps/web/app/lib/vm/` と cron / `apps/vm-control` に足すこと。

ジョブ status は `queued` / `running` / `succeeded` / `failed`、予約の `provision_status` は
`queued` / `provisioning` / `provisioned` / `deprovisioning` / `deprovisioned` / `failed`（+ null）。
詳しい適用手順は `docs/phase1-vm-provisioning.md` を参照。

### オンライン決済（Phase 3 / Stripe）

`PAYMENTS_ENABLED=true` の環境だけ、予約作成後に Stripe Checkout で支払い、
webhook の入金確認で予約を `confirmed` にする。未設定・false の環境は従来どおり
管理者の手動確定だけで動く（既定オフ）。

- 決済開始: `POST /api/payments/checkout`（金額は `reservations.total_price`、税込）
- webhook: `POST /api/stripe/webhook`（署名検証 + `stripe_payment_events` で冪等）
- 返金: 管理画面の予約詳細から全額返金。利用者キャンセルは開始 24 時間前まで自動返金
- 未払いの放置: 30 分で cron が自動キャンセル

適用順・環境変数・Stripe ダッシュボード設定は `docs/phase3-stripe-payments.md` を参照。

## ローカル起動

前提: Node.js 20 以上、npm。

```bash
# 依存関係
cd apps/web
npm ci

# 環境変数（ダミー値のサンプルからコピーして自分の値を入れる）
cp ../../.env.example .env.local
# .env.local を編集（Supabase の URL / anon key など）

# 開発サーバー
npm run dev
# → http://localhost:3000
```

型チェック・テスト・本番ビルド（CI と同じコマンド）:

```bash
npx tsc --noEmit
npm test
npm run build
```

`next build` は `NEXT_PUBLIC_SUPABASE_URL` と `NEXT_PUBLIC_SUPABASE_ANON_KEY` が未設定でも通るが、
ダミー値を入れておくとビルド時の警告を避けられる。

Docker Compose で web を動かす場合:

```bash
cp .env.example .env   # リポジトリ直下
docker compose up
```

`_src/test/mock-vm-control/server.js` を使うと、GCP を触らずに払い出しの流れを確認できる。
`VM_CONTROL_URL=http://localhost:8081` にすると、cron からの呼び出しは ID トークン無しで通る。

## デプロイ

`main` への push で GitHub Actions が動く（パスフィルタあり）。

- `apps/web/**` の変更 → `.github/workflows/deploy-web.yml` → Cloud Run `rsp-web`
- `apps/vm-control/**` の変更 → `.github/workflows/deploy-vm-control.yml` → Cloud Run `rsp-vm-control`

どちらも Workload Identity で GCP に認証する。リポジトリの Secrets に以下が必要。

| Secret | 用途 |
| --- | --- |
| `GCP_PROJECT_ID` | GCP プロジェクト ID |
| `GCP_REGION` | Cloud Run のリージョン |
| `AR_REPO` | Artifact Registry のリポジトリ |
| `GCP_WORKLOAD_IDENTITY` | Workload Identity Provider |
| `GCP_SA_EMAIL` | デプロイに使うサービスアカウント |
| `NEXT_PUBLIC_SUPABASE_URL` | Web のビルド引数 |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Web のビルド引数 |

デプロイ後の Cloud Scheduler は `/api/cron/vm-provisioner` を `Authorization: Bearer $CRON_SECRET` 付きで
5 分おきに呼ぶ設定になっている（Scheduler 側はリポジトリ外の設定）。

CI（`.github/workflows/ci.yml`）は PR と `main` への push で `npm ci` → `npx tsc --noEmit` → `npm test` → `next build`
を実行する。Supabase の値はダミーでよい。

## 環境変数一覧

値はすべてダミー。実際の値は Cloud Run / ローカルの `.env.local` に設定し、リポジトリにはコミットしない。

### Web（`apps/web`）

| 変数 | 必須 | 用途 |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | ○ | Supabase プロジェクトの URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | ○ | Supabase の anon key（ブラウザ用） |
| `SUPABASE_SERVICE_ROLE_KEY` | ○ | サーバー側で RLS を迂回する管理用キー。クライアントに出さない |
| `ADMIN_EMAILS` | ○ | 管理者とみなすメールアドレス（カンマ区切り） |
| `RESEND_API_KEY` | ○ | Resend の API キー |
| `FROM_EMAIL` | ○ | 送信元アドレス（例 `noreply@beql.jp`） |
| `VM_CONTROL_URL` | ○ | `rsp-vm-control` の URL（ID トークンの audience にもなる） |
| `VM_CONTROL_AUTH` | – | `id_token` / `none`。未指定なら本番は id_token、localhost は none |
| `CRON_SECRET` | ○ | cron エンドポイントの Bearer トークン |
| `OBS_VM_DEFAULT_PASSWORD` | – | OBS VM の初期 RDP パスワード（DB には暗号化して保存） |
| `RDP_ENC_KEY` | ○ | RDP パスワードの暗号化鍵（32 バイト hex/base64）。Secret Manager `rdp-enc-key` |
| `VM_DEPROVISION_GRACE_MINUTES` | – | 終了後 VM を残す猶予（既定 15 分） |
| `VM_RECONCILE_MIN_AGE_MINUTES` | – | 夜間突合で削除しない最低経過時間（既定 120 分） |
| `VM_JOB_MAX_ATTEMPTS` | – | 同一ジョブの最大試行回数（既定 3） |
| `MEDIAMTX_API_URL` | – | MediaMTX の Control API URL（`/api/srt-status` 用） |
| `SRT_PUBLIC_HOST` | – | 案内する SRT ホスト（例 `srt.beql.jp`） |
| `SRT_ALLOW_BEFORE_MINUTES` | – | 開始何分前から SRT 接続を許可するか（既定 5） |
| `SRT_ALLOW_AFTER_MINUTES` | – | 終了何分後まで許可するか（既定 15） |
| `OBS_BLOCK_MARGIN_MINUTES` | – | 上記の旧名フォールバック |
| `NEXT_PUBLIC_SRT_MAX_IDS_PER_RESERVATION` | – | 1 予約あたりの最大 streamid 数 |
| `GCP_STATS_AGENT_URL` / `GCP_STATS_TOKEN` | – | VM のメトリクス取得用エージェント |
| `YOUTUBE_API_KEY` | – | ライブ配信モニターの YouTube 連携 |
| `YOUTUBE_RTMPS_SERVER_URL` | – | YouTube への RTMPS 送信先 |
| `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` | – | Twitch 連携 |
| `TWITCH_DEFAULT_INGEST_SERVER` | – | Twitch の既定 ingest |
| `NEXTAUTH_URL` | – | サインアウト時のリダイレクト先 |
| `PAYMENTS_ENABLED` | – | `true` で Stripe 決済を有効化（未設定・false は手動確定運用） |
| `STRIPE_SECRET_KEY` | – | Stripe の秘密鍵（決済有効時は必須。サーバー専用） |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | – | Stripe の公開鍵（決済有効時は必須） |
| `STRIPE_WEBHOOK_SECRET` | – | webhook の署名検証シークレット（決済有効時は必須） |
| `PAYMENT_BASE_URL` | – | Checkout の戻り先 URL（未設定なら `NEXTAUTH_URL`） |

### vm-control（`apps/vm-control`）

Cloud Run の環境変数として設定する。

| 変数 | 用途 |
| --- | --- |
| `PORT` | 待ち受けポート（Cloud Run が注入） |
| `GCP_PROJECT_ID` | Compute API を叩くプロジェクト |
| `GCE_ZONE` | インスタンスのゾーン |
| `GCE_INSTANCE_NAME` | 既定のインスタンス名 |
| `GCE_MACHINE_TYPE` | 払い出し時のマシンタイプ |

## 補足

- Supabase のテーブル定義（`reservations` / `plans` / `profiles` など）は `_src/supabase/` の SQL を参照。
  払い出し関連は `migration_vm_provision.sql` → `migration_vm_provision_phase1.sql`、
  SRT 認証の索引は続けて `migration_srt_path_index.sql` の順に適用する
  （索引はアプリのデプロイより先。詳細は `docs/phase2-user-experience.md`）。
- 決済（Stripe 等）は未実装。
- `.env`、`.env.local`、`*.bak`、ビルド成果物は `.gitignore` 済み。
