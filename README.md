# RaceStreamPro

マルチカメラ SRT 配信のレンタルサービス。予約した時間枠に合わせて SRT 接続情報（streamid / passphrase）を発行し、
`srt_obs` プランでは配信用の Windows OBS VM も貸し出す。本番は https://rsp.beql.jp で稼働している。

## サービス概要

- ユーザーは Supabase Auth でログインし、プラン（`srt_only` / `srt_obs`）と時間枠を予約する。
- 予約が確定すると、カメラ台数分の SRT 接続情報を発行し、Resend でメール送信する。
- 配信は自前の MediaMTX（GCE）で受ける。MediaMTX は SRT 接続時に HTTP 認証で
  `apps/web` の `/api/mediamtx-auth` に問い合わせ、予約とパスフレーズを照合する。
- `srt_obs` の予約では、開始時刻に合わせて GCE 上の Windows OBS VM を起動し、終了後に停止する。
- β ユーザーは `profiles.beta_approved` で制御している。

## システム構成

| レイヤー | 実装 | 稼働場所 |
| --- | --- | --- |
| Web / API | Next.js 15（App Router, `apps/web`） | Cloud Run `rsp-web`（asia-northeast1） |
| DB / Auth | Supabase（Postgres + Auth） | Supabase マネージド |
| VM 払い出し制御 | `apps/vm-control`（Node の素の HTTP、GCP Compute API を操作） | Cloud Run `rsp-vm-control`（`--no-allow-unauthenticated`） |
| 払い出しジョブ実行 | Cloud Scheduler → `apps/web/app/api/cron/vm-provisioner` | Cloud Run `rsp-web` |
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
apps/vm-control/   VM の起動・停止・払い出しを行う Cloud Run サービス
_src/supabase/     Supabase のマイグレーション SQL
_src/test/         モックの vm-control（ローカル確認用）
.github/workflows/ デプロイ（deploy-web / deploy-vm-control）と CI
```

### VM 払い出しの正となる実装

**VM 払い出しの正となる実装は `apps/vm-control` + Cloud Scheduler（`/api/cron/vm-provisioner`）である。**
`apps/web/worker/provisioner.mjs` は旧実装で、現在の払い出し経路からは呼ばれていない。新しい挙動を足す場合は
`apps/vm-control` と cron 側を直すこと。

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

型チェックと本番ビルド（CI と同じコマンド）:

```bash
npx tsc --noEmit
npm run build
```

`next build` は `NEXT_PUBLIC_SUPABASE_URL` と `NEXT_PUBLIC_SUPABASE_ANON_KEY` が未設定でも通るが、
ダミー値を入れておくとビルド時の警告を避けられる。

Docker Compose で web + worker（旧実装）をまとめて動かす場合:

```bash
cp .env.example .env   # リポジトリ直下
docker compose up
```

`_src/test/mock-vm-control/server.js` を使うと、GCP を触らずに払い出しの流れを確認できる。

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

CI（`.github/workflows/ci.yml`）は PR と `main` への push で `npm ci` → `npx tsc --noEmit` → `next build` を実行する。
Supabase の値はダミーでよい。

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
| `VM_CONTROL_URL` | ○ | `rsp-vm-control` の URL |
| `CRON_SECRET` | ○ | cron エンドポイントの Bearer トークン |
| `OBS_VM_DEFAULT_PASSWORD` | – | OBS VM の初期 RDP パスワード |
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
- 決済（Stripe 等）は未実装。
- `.env`、`.env.local`、`*.bak`、ビルド成果物は `.gitignore` 済み。
