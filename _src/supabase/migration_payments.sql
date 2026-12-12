-- =============================================================
-- migration_payments.sql
-- Phase 3: 予約のオンライン決済（Stripe）
--
-- 目的:
--   1. 予約に決済情報（Checkout Session / PaymentIntent / 支払い状況）を持たせる
--   2. webhook のイベント ID を記録し、同じイベントを二度処理しない
--   3. 未払いの自動キャンセル（30 分）を引くための部分インデックスを張る
--
-- 適用順:
--   1. migration_vm_provision.sql
--   2. migration_vm_provision_phase1.sql
--   3. migration_srt_path_index.sql
--   4. このファイル
--   どれも冪等（何度実行しても安全）。既存データは payment_status='unpaid' で埋まる。
--
-- ロールバック:
--   drop table if exists public.stripe_payment_events;
--   drop index if exists public.idx_reservations_unpaid;
--   drop index if exists public.uq_reservations_checkout_session;
--   drop index if exists public.uq_reservations_payment_intent;
--   alter table public.reservations drop constraint if exists reservations_payment_status_check;
--   alter table public.reservations
--     drop column if exists stripe_checkout_session_id,
--     drop column if exists stripe_payment_intent_id,
--     drop column if exists payment_status,
--     drop column if exists paid_at,
--     drop column if exists amount_paid,
--     drop column if exists stripe_receipt_url;
--   （Web を旧リビジョンに戻せば PAYMENTS_ENABLED 未設定で従来どおり動く）
-- =============================================================

begin;

-- -------------------------------------------------------------
-- 0. 前提テーブルの確認
-- -------------------------------------------------------------
do $$
begin
  if to_regclass('public.reservations') is null then
    raise exception 'reservations がありません。先に migration_vm_provision.sql を適用してください。';
  end if;
end $$;

-- -------------------------------------------------------------
-- 1. reservations に決済列を追加
--    payment_status は「追加 → 既存を埋める → NOT NULL + CHECK」の順にする。
--    既存予約はすべて未払い（unpaid）として扱う。
-- -------------------------------------------------------------
alter table public.reservations add column if not exists stripe_checkout_session_id text;
alter table public.reservations add column if not exists stripe_payment_intent_id text;
-- default を付けて追加する: 追加〜backfill〜not null の間に旧リビジョンが insert しても
-- payment_status が NULL にならず、set not null が文全体ロールバックで失敗しない。
alter table public.reservations add column if not exists payment_status text default 'unpaid';
alter table public.reservations add column if not exists paid_at timestamptz;
alter table public.reservations add column if not exists amount_paid integer;
alter table public.reservations add column if not exists stripe_receipt_url text;

-- 1-1. 旧 CHECK があれば外す（値の正規化より先）
do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.reservations'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%payment_status%'
  loop
    execute format('alter table public.reservations drop constraint %I', c.conname);
  end loop;
end $$;

-- 1-2. 既存データを unpaid で埋め、想定外の値も寄せる
update public.reservations
  set payment_status = 'unpaid'
  where payment_status is null;

update public.reservations
  set payment_status = 'unpaid'
  where payment_status not in ('unpaid', 'paid', 'refunded', 'failed');

-- 1-3. 既定値・NOT NULL・CHECK
alter table public.reservations alter column payment_status set default 'unpaid';
alter table public.reservations alter column payment_status set not null;

alter table public.reservations
  add constraint reservations_payment_status_check
  check (payment_status in ('unpaid', 'paid', 'refunded', 'failed'));

-- 1-4. 索引
-- 未払いの自動キャンセル（cron）用。カード決済に失敗したまま（failed）も枠を手放す対象。
-- 条件が変わったので、既存の部分インデックスがあれば作り直す。
drop index if exists public.idx_reservations_unpaid;
create index if not exists idx_reservations_unpaid
  on public.reservations (created_at)
  where status = 'pending' and payment_status in ('unpaid', 'failed');

-- 同じ Stripe セッション / PaymentIntent が複数予約に付かないようにする
create unique index if not exists uq_reservations_checkout_session
  on public.reservations (stripe_checkout_session_id)
  where stripe_checkout_session_id is not null;

create unique index if not exists uq_reservations_payment_intent
  on public.reservations (stripe_payment_intent_id)
  where stripe_payment_intent_id is not null;

-- -------------------------------------------------------------
-- 2. webhook のイベント記録（冪等処理の要）
--    同じ event_id の 2 回目は INSERT が 23505 で弾かれ、処理をスキップする。
-- -------------------------------------------------------------
create table if not exists public.stripe_payment_events (
  event_id       text primary key,
  type           text not null,
  reservation_id uuid references public.reservations(id) on delete set null,
  status         text not null default 'received',
  received_at    timestamptz not null default now(),
  processed_at   timestamptz
);

-- 既存テーブル（status 列が無い版を適用済みの環境）にも足せるようにする
alter table public.stripe_payment_events
  add column if not exists status text not null default 'received';
alter table public.stripe_payment_events
  add column if not exists processed_at timestamptz;

-- 未処理（received）のまま残ったイベントは、Stripe の再送で再適用する対象。
-- received 以外の値は許可しない。
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'stripe_payment_events_status_check'
      and conrelid = 'public.stripe_payment_events'::regclass
  ) then
    alter table public.stripe_payment_events
      add constraint stripe_payment_events_status_check
      check (status in ('received', 'processed'));
  end if;
end $$;

comment on table public.stripe_payment_events is
  'Stripe webhook の処理済みイベント。event_id の主キーで二重処理を防ぎ、status=received のまま残った行は再適用する。';

create index if not exists idx_stripe_payment_events_reservation
  on public.stripe_payment_events (reservation_id);

-- 「claim したまま落ちた」行の再適用判定用
create index if not exists idx_stripe_payment_events_unprocessed
  on public.stripe_payment_events (received_at)
  where status = 'received';

alter table public.stripe_payment_events enable row level security;

drop policy if exists service_role_all_stripe_payment_events on public.stripe_payment_events;
create policy service_role_all_stripe_payment_events
  on public.stripe_payment_events for all
  using (auth.role() = 'service_role');

-- -------------------------------------------------------------
-- 3. 確認クエリ
-- -------------------------------------------------------------
select 'reservations.payment_status' as check_target, payment_status, count(*) as rows
from public.reservations
group by payment_status
union all
select 'stripe_payment_events', type, count(*)
from public.stripe_payment_events
group by type
order by check_target, rows desc;

commit;
