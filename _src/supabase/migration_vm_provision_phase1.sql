-- =============================================================
-- migration_vm_provision_phase1.sql
-- Phase 1: 払い出し経路の一本化に伴うスキーマ整合
--
-- 目的:
--   1. provisioning_jobs.status を queued / running / succeeded / failed に統一
--   2. reservation_resources の resource_type → kind を実装に合わせる
--   3. 同一予約 × action の active ジョブを 1 本に制限（二重投入の防止）
--   4. reservations.provision_status の旧値を正規化し CHECK を付ける
--
-- 適用順:
--   先に migration_vm_provision.sql が必要（未適用ならこのファイルは中断する）。
--   既存データを壊さないよう「制約を外す → 値を直す → 制約を付け直す」の順で実行する。
--   何度実行しても安全（冪等）。
--
-- 前提: Supabase の SQL Editor か psql で 1 回実行する。
-- =============================================================

begin;

-- -------------------------------------------------------------
-- 0. 前提テーブルの確認
-- -------------------------------------------------------------
do $$
begin
  if to_regclass('public.provisioning_jobs') is null
     or to_regclass('public.reservation_resources') is null then
    raise exception
      'provisioning_jobs / reservation_resources がありません。先に migration_vm_provision.sql を適用してください。';
  end if;
end $$;

-- -------------------------------------------------------------
-- 1. provisioning_jobs: 旧 CHECK を外す（値の書き換えより先）
-- -------------------------------------------------------------
do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.provisioning_jobs'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%status%'
  loop
    execute format('alter table public.provisioning_jobs drop constraint %I', c.conname);
  end loop;
end $$;

-- -------------------------------------------------------------
-- 2. provisioning_jobs: 旧語彙を正規化
--    pending → queued / error → failed
-- -------------------------------------------------------------
update public.provisioning_jobs set status = 'queued' where status = 'pending';
update public.provisioning_jobs set status = 'failed' where status = 'error';

-- 同じ予約 × action で active が複数ある場合は、新しい 1 本だけ残す
update public.provisioning_jobs j
set status = 'failed',
    last_error = coalesce(j.last_error, 'deduplicated by migration_vm_provision_phase1')
where j.status in ('queued', 'running')
  and exists (
    select 1
    from public.provisioning_jobs k
    where k.reservation_id = j.reservation_id
      and k.action = j.action
      and k.status in ('queued', 'running')
      and (k.created_at > j.created_at
           or (k.created_at = j.created_at and k.id::text > j.id::text))
  );

-- -------------------------------------------------------------
-- 3. provisioning_jobs: 新しい CHECK とインデックス
-- -------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.provisioning_jobs'::regclass
      and conname = 'provisioning_jobs_status_check'
  ) then
    alter table public.provisioning_jobs
      add constraint provisioning_jobs_status_check
      check (status in ('queued', 'running', 'succeeded', 'failed'));
  end if;
end $$;

drop index if exists public.idx_provisioning_jobs_status;
create index if not exists idx_provisioning_jobs_status
  on public.provisioning_jobs (status, created_at)
  where status in ('queued', 'running');

-- 同一予約 × action の active ジョブは 1 本だけ（cron の二重投入を DB でも防ぐ）
create unique index if not exists uq_provisioning_jobs_active
  on public.provisioning_jobs (reservation_id, action)
  where status in ('queued', 'running');

-- -------------------------------------------------------------
-- 4. reservation_resources: resource_type → kind
--    コード（cron / API / 画面）は kind を使う。既存データはそのまま移す。
-- -------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'reservation_resources'
      and column_name = 'resource_type'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'reservation_resources'
      and column_name = 'kind'
  ) then
    alter table public.reservation_resources rename column resource_type to kind;
  end if;
end $$;

-- 両方ある環境（手作業で kind を足した等）は kind に寄せて resource_type を落とす
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'reservation_resources'
      and column_name = 'resource_type'
  ) and exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'reservation_resources'
      and column_name = 'kind'
  ) then
    update public.reservation_resources
      set kind = resource_type
      where kind is null;
    alter table public.reservation_resources drop column resource_type;
  end if;
end $$;

-- 一意制約を作り直す（列名変更後も (reservation_id, kind) で 1 行に）
do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.reservation_resources'::regclass
      and contype = 'u'
  loop
    execute format('alter table public.reservation_resources drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.reservation_resources alter column kind set not null;
alter table public.reservation_resources
  add constraint uq_reservation_resource unique (reservation_id, kind);

-- -------------------------------------------------------------
-- 5. reservations.provision_status: 旧値を正規化して CHECK
--    正: queued / provisioning / provisioned / deprovisioning / deprovisioned / failed
--
--    注意: 既存の CHECK（旧語彙のみ許可）が残っていると、'provisioned' への
--    書き換えが 23514 で弾かれる。値の書き換えより先に必ず外す。
-- -------------------------------------------------------------

-- 5-0. 列の制約をコードの前提（null = 未払い出し）に合わせる
--      既存DBでは NOT NULL / DEFAULT 'none' が付いていることがあり、
--      そのままだと null への正規化も、'none' 以外の値の INSERT もできない。
alter table public.reservations alter column provision_status drop not null;
alter table public.reservations alter column provision_status drop default;

-- 5-1. provision_status に関する既存 CHECK をすべて外す
do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.reservations'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%provision_status%'
  loop
    execute format('alter table public.reservations drop constraint %I', c.conname);
  end loop;
end $$;

-- 5-2. 旧値を正規化
update public.reservations
  set provision_status = case
    when gcp_instance_name is not null then 'provisioned'
    else 'failed'
  end
  where provision_status in ('running', 'ready');

update public.reservations set provision_status = 'failed'         where provision_status = 'error';
update public.reservations set provision_status = 'deprovisioning' where provision_status = 'stopping';
update public.reservations set provision_status = 'deprovisioned'  where provision_status = 'deleted';
-- 上記で拾いきれない旧値（'none' など）も、VM が紐づいていれば failed、無ければ null に寄せる
update public.reservations
  set provision_status = case
    when gcp_instance_name is not null then 'failed'
    else null
  end
where provision_status is not null
  and provision_status not in (
    'queued', 'provisioning', 'provisioned',
    'deprovisioning', 'deprovisioned', 'failed'
  );

-- 5-3. 新しい CHECK を付ける
alter table public.reservations
  add constraint reservations_provision_status_check
  check (
    provision_status is null
    or provision_status in (
      'queued', 'provisioning', 'provisioned',
      'deprovisioning', 'deprovisioned', 'failed'
    )
  );

-- -------------------------------------------------------------
-- 6. 確認クエリ
-- -------------------------------------------------------------
select 'provisioning_jobs.status' as check_target, status, count(*) as rows
from public.provisioning_jobs
group by status
union all
select 'reservations.provision_status', coalesce(provision_status, '(null)'), count(*)
from public.reservations
group by provision_status
union all
select 'reservation_resources.kind', kind, count(*)
from public.reservation_resources
group by kind
order by check_target, rows desc;

commit;
