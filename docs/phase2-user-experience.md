# Phase 2: 利用者向け体験の改善（アプリ側）

予約した利用者が「待てばいいのか、失敗したのか、何をすればいいのか」を画面上で判断でき、
運営が払い出しをやり直せるようにする。あわせて SRT 認証をパス名の索引引きに変え、
文言を ja / en / de / fr で揃える。

対象は Next.js アプリと DB（migration）、SRT 認証まで。VM 側
（ゴールデンイメージ・ファイアウォール・パスワード・OBS 自動設定・メトリクスエージェント）は触らない。
実環境への適用はまだ行っていない。

---

## 1. 変更点

| # | 内容 | 主なファイル |
| --- | --- | --- |
| 1 | SRT パス名を `cam{n}-{予約ID先頭8桁}` に統一（発行・解析を 1 モジュールに集約） | `app/lib/srt/path.ts`、`app/lib/srt/resource.ts`、`api/reservations/route.ts` |
| 2 | 認証を `reservation_resources` の全件走査から、`srt_paths`（path 主キー）の 1 行引きに変更。旧形式は互換維持 | `app/lib/srt/auth.ts`、`api/mediamtx-auth/route.ts`、`_src/supabase/migration_srt_path_index.sql` |
| 3 | 予約詳細の VM 状態表示: 経過時間・起動までの目安・試行回数、失敗時は利用者向け文言と管理者向け詳細を分離 | `app/lib/vm/status-view.ts`、`app/reservations/[id]/ConnectionInfoPanel.tsx`、`api/reservations/[id]/provision-status/route.ts` |
| 4 | 管理画面の運用操作: 「払い出しを再実行」「VM を今すぐ削除」＋確認ステップ | `app/lib/vm/admin-actions.ts`、`api/admin/reservations/[id]/vm-provision/route.ts`、`app/admin/reservations/[id]/page.tsx` |
| 5 | 画面・メールの文言を ja/en/de/fr に（予約詳細、予約メール 4 種、カメラ担当者向け SRT 情報メール） | `app/lib/i18n/dict.ts`、`app/lib/email.ts`、`api/reservations/[id]/send-srt-info/route.ts` |
| 6 | モニターの表示をパス名の索引に合わせて安定化（`srt_paths` があればそれを正とする） | `api/srt-status/route.ts` |
| 7 | ユニットテスト 81 件追加（計 134 件） | `tests/srt/`、`tests/vm/status-view.test.ts`、`tests/vm/admin-actions.test.ts`、`tests/i18n/` |

### SRT パス名の規則

```
新: cam{n}-{予約IDの先頭8桁}        例 cam1-8f3a2b1c
旧: resv_{予約ID}_{n}               例 resv_8f3a2b1c-aaaa-bbbb-cccc-1234567890ab_1
```

- 予約作成時に発行するパスは必ず新形式（`buildSrtPath`）。予約IDの先頭 8 桁はハイフンを除いた値で、
  従来の `String(id).slice(0, 8)` と同じ結果になる（UUID の最初のハイフンは 9 文字目）。
- 旧形式は**認証だけ**通す。新しい発行はしない。運用が落ち着いたら
  `LEGACY_SRT_PATH_PATTERN` と互換経路を削除する（このドキュメントの「残課題」参照）。

### 認証の引き方（変更前 → 変更後）

```
変更前: reservation_resources(kind=srt) を全件取得し、items[] をアプリ側で総当たり
変更後: 1. srt_paths を path で 1 行引き（主キー）        ← 新形式・バックフィル済みの旧形式
        2. 見つからない旧形式のみ、パスに埋まっている予約IDで
           reservation_resources を 1 行引き、その items[] から一致するカメラを探す
        3. どちらでもないパスは DB を触らず 401
```

- パスフレーズは `reservation_resources.data` を正とし、`srt_paths` には複製しない
  （索引テーブルに秘密を増やさない）。照合は `crypto.timingSafeEqual`。
- `srt_paths` は migration のトリガで `reservation_resources(kind=srt)` の書き込みに追従する。
  アプリ側に同期処理を増やしていないため、既存の書き込み経路（予約作成・upsert）はそのままでよい。
- 失敗理由（`not_found` / `bad_passphrase`）はサーバーログにだけ出し、外部へはどちらも 401。
  リクエストボディやパスフレーズはログに出さない。

### VM 状態表示の分岐

`buildVmStatusView()` が返す `kind` で画面を切り替える。

| kind | 条件 | 画面 |
| --- | --- | --- |
| `ready` | `provision_status = provisioned` かつ RDP 情報あり | RDP 接続情報 |
| `preparing` | ジョブ `queued` / `provision_status = queued` | 「起動準備中」＋経過時間＋残り目安（既定 5 分）＋試行回数 |
| `starting` | ジョブ `running` / `provision_status = provisioning` | 「起動しています」＋経過時間＋残り目安 |
| `retrying` | 失敗したが試行回数 < 上限（既定 3） | 「まもなく自動で再試行します」＋試行回数 |
| `failed` | 失敗かつ試行回数 ≥ 上限 | 「サポートまでご連絡ください」（エラー詳細は出さない） |
| `finalizing` | `deprovisioning` | 「VM を削除しています」 |
| `removed` | `deprovisioned` | 「予約終了につき削除されました」 |
| `not-assigned` | `provision_status` もジョブも無い | 「予約開始時刻に自動で起動します」 |

`last_error` は `provision-status` API が**管理者にだけ**返す（`is_admin` と `active_job` も同梱）。

### 管理画面の二重実行防止

1. 画面: 実行中ジョブがあるときボタンを無効化。押しても確認ステップ（戻る / 実行する）を挟む。
2. API: `planAdminAction()` が「実行中ジョブ」「直前に積んだばかり（既定 30 秒）」「削除中」「払い出し済み」
   を弾き、`skipped` と理由を返す。
3. DB: `uq_provisioning_jobs_active`（`reservation_id, action` where `status in ('queued','running')`）。
   競合した場合は 23505 を `skipped: already_active` に変換する。

「払い出しを再実行」は**失敗した provision ジョブを queued に戻す**（試行回数 0 にリセット）。
新しい行を増やさないので、履歴が二重にならない。

### 文言（i18n）

- 対象: 予約詳細ページの見出し・項目名・ステータス・VM 状態、予約メール 4 種
  （受付 / 確定 / キャンセル / 時間変更）、カメラ担当者向け SRT 情報メール。
- 言語は `profiles.locale`（無ければ `ja`）。メールの日時は `profiles.timezone`
  （無ければ `Asia/Tokyo`）で表示する。
- 対象外: 管理画面（運営者専用のため日本語のまま）、RDP の接続手順
  （アクセス方式＝ファイアウォール等が保留中のため、確定後にまとめて直す）。
- 辞書は `app/lib/i18n/dict.ts` の 1 か所。ロケール間でキーが揃っていることをテストで見張る。

---

## 2. migration の適用順

**アプリをデプロイする前に** SQL を適用する（アプリは `srt_paths` を参照するため、
テーブルが無いと SRT 認証が 500 になる。コード側は 42P01 を検知して明示ログを出す）。

1. `_src/supabase/migration_vm_provision.sql`（適用済みのはず）
2. `_src/supabase/migration_vm_provision_phase1.sql`（適用済みのはず）
3. `_src/supabase/migration_srt_path_index.sql` ← 今回

```sql
-- Supabase の SQL Editor か psql で 1 回実行（冪等・トランザクション内）
-- 末尾の確認クエリで indexed_paths > 0、new_format / legacy_format の内訳を見る
```

- 既存データは変更しない。`reservation_resources` を読み出して `srt_paths` を作るだけ。
- トリガ `trg_reservation_resources_srt_paths` が以後の書き込みを同期する。
- ロールバックする場合: トリガ → 関数 → テーブルを落とす（アプリを戻すのが先）。

```sql
drop trigger if exists trg_reservation_resources_srt_paths on public.reservation_resources;
drop function if exists public.sync_srt_paths_from_resource();
drop table if exists public.srt_paths;
```

### デプロイ順

1. migration 2 番目まで適用済みの状態で `migration_srt_path_index.sql` を適用し、確認クエリを見る
2. `rsp-web` をデプロイ（`Deploy Web`）。`/api/mediamtx-auth` が新経路になる
3. 実機の SRT 受信で 1 本通す（下の「残る確認」）

`rsp-vm-control` は今回変更しない（デプロイ不要）。

---

## 3. テスト

```bash
cd apps/web
npx tsc --noEmit
npm test          # vitest 134 件
npx next build
```

追加したテスト:

- `tests/srt/path.test.ts` — パス名の生成・解析、旧形式の UUID 正規化、認証の引き方の決定、stream id の正規化
- `tests/srt/resource.test.ts` — SRT リソースの組み立て・読み取り（items[] / 旧 stream_key）、索引行の生成
- `tests/srt/auth.test.ts` — 索引引き・旧形式フォールバック・誤パスフレーズ・不正パスで DB を触らないこと
- `tests/vm/status-view.test.ts` — 状態表示の全分岐、経過時間、残り目安、管理者だけに詳細
- `tests/vm/admin-actions.test.ts` — 再実行 / 削除の判断、二重実行（実行中・クールダウン）の拒否
- `tests/i18n/dict.test.ts` — 4 言語のキー一致、空文言なし、プレースホルダ一致

---

## 4. 実環境で残る確認

コードでは確認できないため、適用後に実環境で見る。

1. **本番の SRT 接続**: 新規予約を 1 件作り、`srt.beql.jp:20000` へ Larix 等で publish。
   - `cam1-{予約ID先頭8桁}` で認証が通り、受信できる
   - 誤ったパスフレーズでは 401（`mediamtx-auth` のログに `bad_passphrase`）
   - 旧形式のパスを持つ既存予約が、期間内なら引き続き認証できる
2. **管理画面の操作**: `/admin/reservations/<id>` で
   - 「払い出しを再実行」→ ジョブが queued に戻り、cron 実行後に provisioned になる
   - 連打・実行中クリックで `skipped` になり、ジョブが増えない
   - 「VM を今すぐ削除」→ deprovision ジョブが 1 本だけ積まれ、VM/ディスク/スナップショットが消える
3. **失敗表示**: 意図的に失敗させ（例: 権限を一時的に外す）、利用者画面にサポート案内だけが出て、
   管理者画面にだけ `last_error` が出ることを確認
4. **メール**: `profiles.locale` を en / de / fr にした利用者で予約を作り、件名・本文・日時が
   その言語・タイムゾーンで届くこと（既存の ja 利用者の文面が変わっていないこと）
5. **移行後の整合**: `srt_paths` の件数が `reservation_resources(kind=srt)` のカメラ数と一致すること
   （migration 末尾の確認クエリ）

## 5. 残課題（今回のスコープ外）

- 旧形式パスの発行停止から一定期間後の互換経路削除（`LEGACY_SRT_PATH_PATTERN` と `auth.ts` の分岐 2）
- 管理画面の多言語化（運営が日本語話者のため今回は見送り）
- RDP 接続手順の文言（ファイアウォール・VM ごとのパスワード・SA 無し VM の設計とセットで）
