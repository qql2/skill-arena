-- ===========================================================================
-- 0021_analytics.sql · 轻量埋点表 analytics_events（2026-12-26）
-- ===========================================================================
-- 用途：推广前先能算转化率。前端匿名上报 page_view / signup / login /
--       domain_create / technique_create / battle_create，utm_* 一起入库。
--
-- 边界（刻意收紧）：
--   · 只开 INSERT 策略，anon / authenticated 都读不到（无 select 策略 = 拒绝）
--   · user_id 由数据库取 auth.uid()，前端传别的值会被 with check 拒绝
--   · 事件名 / visitor_id 有正则约束，字段长度由前端截断
--   · 不装 GA / 百度 / CF Web Analytics 等第三方脚本
--
-- 幂等：if not exists / drop policy if exists；不改旧表。
-- 回滚：drop table if exists analytics_events;
-- ===========================================================================

create table if not exists analytics_events (
  id           bigserial   primary key,
  created_at   timestamptz not null default now(),
  visitor_id   text        not null,
  user_id      uuid,
  event        text        not null,
  path         text,
  referrer     text,
  domain_id    text,
  utm_source   text,
  utm_medium   text,
  utm_campaign text,
  utm_content  text,
  utm_term     text,
  meta         jsonb,
  constraint analytics_events_event_ck   check (event ~ '^[a-z][a-z0-9_]{1,39}$'),
  constraint analytics_events_visitor_ck check (visitor_id ~ '^[A-Za-z0-9_-]{8,64}$')
);

comment on table  analytics_events is '最轻埋点：匿名 INSERT，service_role 读；转化率 = 相邻事件人数比';
comment on column analytics_events.visitor_id is '浏览器本地随机 id（localStorage sa_vid），不关联任何个人身份';
comment on column analytics_events.user_id    is '登录用户 = auth.uid()（DB 默认值，前端不可伪造）；匿名为空';
comment on column analytics_events.event is 'page_view | signup | login | domain_create | technique_create | battle_create';
comment on column analytics_events.meta  is '事件附带的小 JSON（如 signup 是否需确认邮箱）';

create index if not exists analytics_events_created_idx on analytics_events (created_at desc);
create index if not exists analytics_events_event_idx   on analytics_events (event, created_at desc);
create index if not exists analytics_events_utm_idx     on analytics_events (utm_source, utm_campaign);

-- user_id 取当前 JWT 的 sub（Supabase / 自托管兼容桩都有 auth.uid()）
alter table analytics_events alter column user_id set default auth.uid();

alter table analytics_events enable row level security;

drop policy if exists analytics_events_insert on analytics_events;
create policy analytics_events_insert on analytics_events
  for insert to anon, authenticated
  with check (user_id is not distinct from auth.uid());

grant insert on table analytics_events to anon, authenticated;
grant usage, select on sequence analytics_events_id_seq to anon, authenticated;
