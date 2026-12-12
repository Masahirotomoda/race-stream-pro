# Phase 3: 予約のオンライン決済（Stripe）

予約作成後に Stripe Checkout で支払い、webhook で入金を確認できたら予約を `confirmed` にする。
**決済は既定オフ**で、`PAYMENTS_ENABLED` を有効にした環境だけが新しい動線になる。
無効時は従来どおり「管理者が手動で確定する」運用のまま動く。

## 全体の流れ

```
予約作成 (POST /api/reservations)          → reservations: status=pending, payment_status=unpaid
   ↓ 「お支払いへ進む」(予約詳細)
POST /api/payments/checkout                → Stripe Checkout Session 作成（金額 = total_price）
   ↓ ユーザーがカード決済
Stripe → POST /api/stripe/webhook          → payment_status=paid, paid_at, amount_paid
   ↓                                          status=confirmed（pending のときだけ）
                                             VM プランなら provision ジョブを投入
```

- 金額は `reservations.total_price`（税込）をそのまま `unit_amount` に使う。
  消費税は税込価格として扱い、Stripe の automatic tax は使わない（登録番号は後日）。
- Checkout の成功 URL / キャンセル URL はどちらも予約詳細
  （`/reservations/{id}?payment=success|cancelled`）。
- `client_reference_id` と `metadata.reservation_id` に予約 ID を入れる。
- 同じ予約で既に open なセッションがあれば再利用する（二重作成しない）。
- 管理者の手動確定は今までどおり可能（`payment_status` は `unpaid` のままで構わない）。

## migration の適用順

Supabase の SQL Editor か `psql` で、**この順に 1 回ずつ**実行する。すべて冪等。

1. `_src/supabase/migration_vm_provision.sql`
2. `_src/supabase/migration_vm_provision_phase1.sql`
3. `_src/supabase/migration_srt_path_index.sql`
4. `_src/supabase/migration_payments.sql` ← 今回追加

`migration_payments.sql` が行うこと:

- `reservations` に `stripe_checkout_session_id`, `stripe_payment_intent_id`,
  `payment_status`（`unpaid` / `paid` / `refunded` / `failed`）, `paid_at`, `amount_paid`,
  `stripe_receipt_url` を追加
- 既存行を `payment_status='unpaid'` で埋め、`NOT NULL` と CHECK を付ける
- 未払い自動キャンセル用の部分インデックス、セッション / PaymentIntent の一意インデックス
- webhook の冪等処理用テーブル `stripe_payment_events`（`event_id` 主キー、RLS は service_role のみ）

## 必要な環境変数

| 変数 | 必須 | 用途 |
| --- | --- | --- |
| `PAYMENTS_ENABLED` | ○ | `true` / `1` / `yes` で決済機能を有効化。未設定・false は従来運用 |
| `STRIPE_SECRET_KEY` | ○ | サーバー側の Stripe API 呼び出し |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | ○ | 有効判定に使用（現状クライアントでは未使用） |
| `STRIPE_WEBHOOK_SECRET` | ○ | webhook の署名検証。未設定だと webhook は 503 |
| `PAYMENT_BASE_URL` | 推奨 | Checkout の戻り先。未設定なら `NEXT_PUBLIC_APP_URL` → `NEXTAUTH_URL` → `http://localhost:3000` |

`PAYMENTS_ENABLED=true` でもキーが欠けていれば無効として扱う（起動時エラーにはしない）。
秘密鍵・webhook シークレットは Secret Manager 等で注入し、**リポジトリにコミットしない**。

## Stripe ダッシュボード側の設定

1. **API キー**（テストモード → 開発者 → API キー）
   - 秘密鍵 `sk_test_...` を `STRIPE_SECRET_KEY` に
   - 公開鍵 `pk_test_...` を `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` に
2. **webhook エンドポイント**（開発者 → Webhook → エンドポイントを追加）
   - URL: `https://<本番ホスト>/api/stripe/webhook`
   - 送信するイベント: `checkout.session.completed`, `payment_intent.payment_failed`
   - 表示される署名シークレット `whsec_...` を `STRIPE_WEBHOOK_SECRET` に
3. **支払い手段**（設定 → 支払い手段）
   - カードを有効化。他の手段を出したくなければオフにしておく（コード側では指定しない）
4. **領収書**
   - 設定 → メール → 「成功した支払いの領収書を送信」を有効化
   - 画面の「領収書を見る」は webhook 時に保存した `Charge.receipt_url` を使う
5. **税**
   - Stripe Tax（automatic tax）は**オンにしない**。価格は税込として扱う
6. 本番に切り替えるときは API キーと webhook エンドポイント（本番モード）を作り直す

## 運用

- **管理画面からの返金**: 予約詳細（`/admin/reservations/{id}`）の「決済・返金」から全額返金。
  `payment_status=refunded` になる。予約のステータスは変えないので、キャンセルもする場合は
  同じ画面のステータス変更を併用する。
- **利用者キャンセルの自動返金**: 入金済みで開始 **24 時間前まで**なら全額返金。
  それ以降は返金しない。閾値は `app/lib/payments/config.ts` の `REFUND_CUTOFF_HOURS`
  （判定は `app/lib/payments/refund.ts` の `cancellationRefundDecision`）。
- **未払いの自動キャンセル**: 予約作成から **30 分**たっても `status=pending` かつ
  `payment_status=unpaid` なら、既存の cron（`/api/cron/vm-provisioner`）が
  `status=cancelled` にする。Stripe 側の Checkout Session が open なら期限切れにする。
  分数は `config.ts` の `UNPAID_TTL_MINUTES`。cron の呼び出し設定（Cloud Scheduler、5 分間隔）は
  Phase 1 から変更なし。VM の設定（`VM_CONTROL_URL`）が無い環境でもこの処理だけは走る。
- **手動確定との併用**: `pending` のまま管理者が確定した予約は自動キャンセルの対象外。
  入金なしで確定した予約は `payment_status=unpaid` のまま残る。

## テスト

`apps/web/tests/payments/` に Stripe SDK をモックしたユニットテストを置いている。

- `config.test.ts` — 有効判定（フラグ × キーの組み合わせ）
- `checkout.test.ts` — 決済可否、金額・URL・metadata・expires_at、セッション再利用
- `webhook.test.ts` — 署名検証（正規・別シークレット・改ざん・欠落）、イベント→効果の変換、
  二度処理しない冪等性、失敗時の claim 解放
- `refund.test.ts` — 24 時間前の返金判定（境界含む）、返金可否、返金パラメータ
- `expiry.test.ts` — 30 分の未払い判定（境界含む）、対象外の状態

```bash
cd apps/web
npx tsc --noEmit
npm test
npm run build
```

## 実環境で残る確認（テストモードで実施）

- [ ] `migration_payments.sql` 適用後、既存予約がすべて `unpaid` になっている
- [ ] `PAYMENTS_ENABLED=true` + テストキーで予約詳細に「お支払いへ進む」が出る
- [ ] テストカード `4242 4242 4242 4242` で決済 → webhook 受信 → `paid` / `confirmed` になる
- [ ] Stripe ダッシュボードの webhook 配信ログで 200 が返っている（署名検証の実地確認）
- [ ] 領収書リンクが開ける（Stripe の領収書メール設定が前提）
- [ ] 開始 24 時間前より前のキャンセルで全額返金、以降のキャンセルで返金なし
- [ ] 管理画面の「全額返金する」で `refunded` になる
- [ ] 未払いのまま 31 分待つと cron で `cancelled` になる（または cron を手動実行）
- [ ] `PAYMENTS_ENABLED` を外すと従来どおり手動確定だけで動く
- [ ] VM プラン（`srt_obs`）の入金確定で払い出しジョブが積まれる

## ロールバック

Web を旧リビジョンに戻し、`PAYMENTS_ENABLED` を外せば従来運用に戻る（列は残っていて害はない）。
DB まで戻す場合の手順は `_src/supabase/migration_payments.sql` 冒頭のコメントに記載。
