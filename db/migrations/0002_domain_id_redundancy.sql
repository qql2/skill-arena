-- ============================================================================
-- 0002 · 三张「裸表」补 domain_id（为 RLS 铺路）
-- ============================================================================
-- 问题：ratings / technique_parts / excluded_combos 没有域列，只能通过 techniques 反查。
--       RLS 里写成 EXISTS 子查询要每行跑一次 join，策略一多就拖慢整个列表页。
-- 做法：加冗余 domain_id，由触发器从 techniques 推导并覆盖客户端传值；补索引。
--
-- 为什么不改主键：主键改动要重建索引 + 影响所有既有查询，风险大于收益。
--                冗余列 + 维护触发器已经够 RLS 用，一致性由触发器保证。
--
-- 幂等：add column if not exists / create or replace / 先 drop 后建触发器
-- 回滚：drop column domain_id（三个表各一句）；触发器随之 drop
-- ============================================================================

alter table technique_parts add column if not exists domain_id text
  references domains(id) on delete cascade;
alter table ratings         add column if not exists domain_id text
  references domains(id) on delete cascade;
alter table excluded_combos add column if not exists domain_id text
  references domains(id) on delete cascade;

comment on column technique_parts.domain_id is '冗余：由 parent_id 的技巧归属推导，供 RLS 一列等值判定';
comment on column ratings.domain_id         is '冗余：由 technique_id 的技巧归属推导，供 RLS 一列等值判定';
comment on column excluded_combos.domain_id is '冗余：由 technique_id 的技巧归属推导，供 RLS 一列等值判定';


-- ---------------------------------------------------------------------------
-- 1. 存量回填
-- ---------------------------------------------------------------------------
update technique_parts tp
   set domain_id = t.domain_id
  from techniques t
 where t.id = tp.parent_id
   and tp.domain_id is distinct from t.domain_id;

update ratings r
   set domain_id = t.domain_id
  from techniques t
 where t.id = r.technique_id
   and r.domain_id is distinct from t.domain_id;

update excluded_combos e
   set domain_id = t.domain_id
  from techniques t
 where t.id = e.technique_id
   and e.domain_id is distinct from t.domain_id;


-- ---------------------------------------------------------------------------
-- 2. 维护触发器：写入时一律以 techniques 的归属为准，客户端传值被覆盖
-- ---------------------------------------------------------------------------
-- 三个小函数而不是一个通用函数：plpgsql 访问不存在的字段会在运行时报错，
-- 通用函数要判断列名，反而更脆。
create or replace function technique_parts_fill_domain() returns trigger
language plpgsql
as $$
begin
  select t.domain_id into new.domain_id from techniques t where t.id = new.parent_id;
  return new;
end $$;

create or replace function ratings_fill_domain() returns trigger
language plpgsql
as $$
begin
  select t.domain_id into new.domain_id from techniques t where t.id = new.technique_id;
  return new;
end $$;

create or replace function excluded_combos_fill_domain() returns trigger
language plpgsql
as $$
begin
  select t.domain_id into new.domain_id from techniques t where t.id = new.technique_id;
  return new;
end $$;

drop trigger if exists technique_parts_fill_domain on technique_parts;
create trigger technique_parts_fill_domain
  before insert or update of parent_id, child_id on technique_parts
  for each row execute function technique_parts_fill_domain();

drop trigger if exists ratings_fill_domain on ratings;
create trigger ratings_fill_domain
  before insert or update of technique_id on ratings
  for each row execute function ratings_fill_domain();

drop trigger if exists excluded_combos_fill_domain on excluded_combos;
create trigger excluded_combos_fill_domain
  before insert or update of technique_id on excluded_combos
  for each row execute function excluded_combos_fill_domain();


-- ---------------------------------------------------------------------------
-- 3. 索引（RLS 判定 + 现有查询都要走）
-- ---------------------------------------------------------------------------
create index if not exists technique_parts_domain_idx on technique_parts (domain_id);
create index if not exists ratings_domain_scenario_idx on ratings (domain_id, scenario_key, rating desc);
create index if not exists excluded_combos_domain_idx on excluded_combos (domain_id);


-- ---------------------------------------------------------------------------
-- 4. 检查：有没有回填漏掉的
-- ---------------------------------------------------------------------------
select
  (select count(*) from ratings          where domain_id is null) as ratings_null,
  (select count(*) from technique_parts  where domain_id is null) as parts_null,
  (select count(*) from excluded_combos  where domain_id is null) as excluded_null;
