-- =============================================================
-- migration_srt_path_index.sql
-- Phase 2: SRT パス名の索引化（認証の全件走査をやめる）
--
-- 目的:
--   1. MediaMTX の認証で「パス → 予約」を 1 行引きできるようにする
--      （これまでは reservation_resources の items[] を全件走査していた）
--   2. パス名を `cam{n}-{予約ID先頭8桁}` に統一し、既存の旧形式
--      `resv_{予約ID}_{n}` も一定期間そのまま認証できるようにする
--
-- 適用順:
--   1. migration_vm_provision.sql
--   2. migration_vm_provision_phase1.sql
--   3. このファイル ← アプリのデプロイより先に適用する
--      （アプリは srt_paths を参照するため、先にテーブルが無いと SRT 認証が 500 になる）
--   何度実行しても安全（冪等）。既存データは変更しない（読み出して索引を作るだけ）。
-- =============================================================

begin;

-- -------------------------------------------------------------
-- 0. 前提テーブルの確認
-- -------------------------------------------------------------
do $$
begin
  if to_regclass('public.reservations') is null
     or to_regclass('public.reservation_resources') is null then
    raise exception
      'reservations / reservation_resources がありません。先に migration_vm_provision.sql を適用してください。';
  end if;
end $$;

-- -------------------------------------------------------------
-- 1. 索引テーブル
--    path を主キーにする（= 認証は path の完全一致 1 行引き）
--    passphrase はここに複製しない（正は reservation_resources.data）。
-- -------------------------------------------------------------
create table if not exists public.srt_paths (
  path           text primary key,
  reservation_id uuid not null references public.reservations(id) on delete cascade,
  camera_index   integer not null default 1,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

comment on table public.srt_paths is
  'MediaMTX の SRT パス名 → 予約の索引。reservation_resources(kind=srt) の items[] からトリガで自動同期する。';

create index if not exists idx_srt_paths_reservation
  on public.srt_paths (reservation_id);

-- -------------------------------------------------------------
-- 2. 既存データのバックフィル（新形式・旧形式の両方を載せる）
--    items[] がある行は各カメラ、無い行は streamid / stream_key を 1 カメラとして扱う。
-- -------------------------------------------------------------
insert into public.srt_paths (path, reservation_id, camera_index)
select distinct on (p.path) p.path, p.reservation_id, p.camera_index
from (
  select
    item->>'streamid'                                        as path,
    rr.reservation_id                                        as reservation_id,
    coalesce(nullif(item->>'camera_index', '')::int, idx::int) as camera_index
  from public.reservation_resources rr
  cross join lateral jsonb_array_elements(
    case
      when jsonb_typeof(rr.data->'items') = 'array' then rr.data->'items'
      else '[]'::jsonb
    end
  ) with ordinality as t(item, idx)
  where rr.kind = 'srt'
    and coalesce(item->>'streamid', '') <> ''

  union all

  select
    coalesce(rr.data->>'streamid', rr.data->>'stream_key') as path,
    rr.reservation_id                                      as reservation_id,
    1                                                      as camera_index
  from public.reservation_resources rr
  where rr.kind = 'srt'
    and jsonb_typeof(rr.data->'items') is distinct from 'array'
    and coalesce(rr.data->>'streamid', rr.data->>'stream_key', '') <> ''
) p
where p.path is not null and p.path <> ''
order by p.path, p.reservation_id
on conflict (path) do update
  set reservation_id = excluded.reservation_id,
      camera_index   = excluded.camera_index,
      updated_at     = now();

-- -------------------------------------------------------------
-- 3. 同期トリガ
--    reservation_resources(kind=srt) の INSERT / UPDATE / DELETE で
--    srt_paths を作り直す。アプリ側の書き込み経路を増やさないための保険。
-- -------------------------------------------------------------
create or replace function public.sync_srt_paths_from_resource()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    if old.kind = 'srt' then
      delete from public.srt_paths where reservation_id = old.reservation_id;
    end if;
    return old;
  end if;

  if tg_op = 'UPDATE' and old.kind = 'srt' and new.kind is distinct from 'srt' then
    delete from public.srt_paths where reservation_id = new.reservation_id;
    return new;
  end if;

  if new.kind is distinct from 'srt' then
    return new;
  end if;

  delete from public.srt_paths where reservation_id = new.reservation_id;

  if jsonb_typeof(new.data->'items') = 'array' then
    insert into public.srt_paths (path, reservation_id, camera_index)
    select distinct on (p.path) p.path, new.reservation_id, p.camera_index
    from (
      select
        item->>'streamid'                                          as path,
        coalesce(nullif(item->>'camera_index', '')::int, idx::int)  as camera_index
      from jsonb_array_elements(new.data->'items') with ordinality as t(item, idx)
      where coalesce(item->>'streamid', '') <> ''
    ) p
    where p.path is not null and p.path <> ''
    on conflict (path) do update
      set reservation_id = excluded.reservation_id,
          camera_index   = excluded.camera_index,
          updated_at     = now();
  else
    insert into public.srt_paths (path, reservation_id, camera_index)
    select coalesce(new.data->>'streamid', new.data->>'stream_key'), new.reservation_id, 1
    where coalesce(new.data->>'streamid', new.data->>'stream_key', '') <> ''
    on conflict (path) do update
      set reservation_id = excluded.reservation_id,
          camera_index   = excluded.camera_index,
          updated_at     = now();
  end if;

  return new;
end;
$$;

drop trigger if exists trg_reservation_resources_srt_paths on public.reservation_resources;
create trigger trg_reservation_resources_srt_paths
  after insert or update or delete on public.reservation_resources
  for each row execute function public.sync_srt_paths_from_resource();

-- -------------------------------------------------------------
-- 4. RLS（読み取りは予約の所有者、書き込みはサービスロールのみ）
-- -------------------------------------------------------------
alter table public.srt_paths enable row level security;

drop policy if exists "users_read_own_srt_paths" on public.srt_paths;
create policy "users_read_own_srt_paths"
  on public.srt_paths for select
  using (
    reservation_id in (
      select id from public.reservations where user_id = auth.uid()
    )
  );

drop policy if exists "service_role_all_srt_paths" on public.srt_paths;
create policy "service_role_all_srt_paths"
  on public.srt_paths for all
  using (auth.role() = 'service_role')
  with check (auth.role() = 'service_role');

-- -------------------------------------------------------------
-- 5. 確認クエリ
--    索引件数 / srt リソース件数 / 形式の内訳（cam- が新形式、resv_ が旧形式）
-- -------------------------------------------------------------
select
  (select count(*) from public.srt_paths)                                as indexed_paths,
  (select count(*) from public.reservation_resources where kind = 'srt') as srt_resources,
  (select count(*) from public.srt_paths where path like 'cam%-%')        as new_format,
  (select count(*) from public.srt_paths where path like 'resv\_%' escape '\') as legacy_format;

commit;
