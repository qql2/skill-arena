-- ============================================================================
-- 0001 · 工作区（租户）落地
-- ============================================================================
-- 目标：给数据加一层「谁的数据」的归属，但不动任何现有行、不重建任何表。
--
-- 做什么：
--   1. 建 workspaces（计费与隔离单位）+ workspace_members（成员，V1 只有 owner）
--   2. domains 加 workspace_id；域名唯一性从「全局」改成「工作区内」
--   3. auth.users 新增用户 → 自动建一个工作区（注册即用，前端不需要初始化逻辑）
--   4. 存量用户补工作区，存量域归属到唯一工作区
--
-- 幂等：全部 if not exists / create or replace / 先 drop 后建触发器，可重复执行。
-- 回滚：drop trigger app_provision / drop column domains.workspace_id / drop table workspaces cascade
--       （回滚只影响归属，不动业务数据）
-- 依赖：无（只依赖 schema.sql 的 domains 表）
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. 工作区
-- ---------------------------------------------------------------------------
-- 注意：owner_id 故意不建到 auth.users 的外键——自托管（纯 PostgREST）没有 auth schema，
--       加了外键这份迁移就只能在 Supabase 上跑。代价是删用户要手工清工作区。
create table if not exists workspaces (
  id         uuid        primary key default gen_random_uuid(),
  owner_id   uuid        not null,
  name       text        not null default '我的工作区',
  plan       text        not null default 'free',
  created_at timestamptz not null default now(),
  constraint workspaces_plan_values check (plan in ('free','pro')),
  constraint workspaces_name_filled check (btrim(name) <> '')
);

create index if not exists workspaces_owner_idx on workspaces (owner_id);

comment on table  workspaces          is '工作区：数据隔离与计费的单位；V1 一人一区';
comment on column workspaces.owner_id is '创建者 auth.users.id（无外键，删用户需手工清理）';
comment on column workspaces.plan     is '套餐：free / pro；额度尚在应用层，未做库级限制';

create table if not exists workspace_members (
  workspace_id uuid        not null references workspaces(id) on delete cascade,
  user_id      uuid        not null,
  role         text        not null default 'owner',
  created_at   timestamptz not null default now(),
  primary key (workspace_id, user_id),
  constraint workspace_members_role_values check (role in ('owner','member','viewer'))
);

create index if not exists workspace_members_user_idx on workspace_members (user_id);

comment on table workspace_members is
  '工作区成员：owner 全权、member 读写、viewer 只读；V1 只写 owner 一条';

-- 建工作区的人自动成为 owner 成员
create or replace function workspaces_owner_member() returns trigger
language plpgsql
as $$
begin
  insert into workspace_members (workspace_id, user_id, role)
  values (new.id, new.owner_id, 'owner')
  on conflict (workspace_id, user_id) do update set role = 'owner';
  return new;
end $$;

drop trigger if exists workspaces_owner_member on workspaces;
create trigger workspaces_owner_member
  after insert on workspaces
  for each row execute function workspaces_owner_member();


-- ---------------------------------------------------------------------------
-- 2. 域挂到工作区
-- ---------------------------------------------------------------------------
alter table domains add column if not exists workspace_id uuid
  references workspaces(id) on delete cascade;

create index if not exists domains_workspace_idx on domains (workspace_id);

comment on column domains.workspace_id is '所属工作区；由触发器自动写入，客户端不可指定';

-- 域名唯一性：全局唯一 → 工作区内唯一（两个工作区可以各有一个「健身」）
drop index if exists domains_name_uniq;
create unique index if not exists domains_workspace_name_uniq
  on domains (workspace_id, lower(btrim(name)))
  where workspace_id is not null;


-- ---------------------------------------------------------------------------
-- 3. 当前请求者的工作区（RLS 与插入默认值共用）
-- ---------------------------------------------------------------------------
-- security definer：内部要读 workspace_members，而那张表本身有 RLS，不 definer 会递归
create or replace function app_current_workspace() returns uuid
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v uuid;
begin
  select m.workspace_id into v
    from workspace_members m
   where m.user_id = auth.uid()
   order by m.created_at, m.workspace_id
   limit 1;
  return v;
end $$;

comment on function app_current_workspace() is
  '当前登录用户的第一个工作区；V1 用于新域自动归属';

-- 新域没带 workspace_id 时自动落到自己的工作区（客户端传值会被覆盖语义取代）
create or replace function domains_assign_workspace() returns trigger
language plpgsql
as $$
begin
  if new.workspace_id is null then
    new.workspace_id := app_current_workspace();
  end if;
  return new;
end $$;

drop trigger if exists domains_assign_workspace on domains;
create trigger domains_assign_workspace
  before insert on domains
  for each row execute function domains_assign_workspace();

-- 已有域的归属不许改（防跨租户搬运）。允许 null → 有值，用于迁移期回填。
create or replace function domains_keep_workspace() returns trigger
language plpgsql
as $$
begin
  if old.workspace_id is not null and new.workspace_id is distinct from old.workspace_id then
    raise exception '域的所属工作区不可修改' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

drop trigger if exists domains_keep_workspace on domains;
create trigger domains_keep_workspace
  before update of workspace_id on domains
  for each row execute function domains_keep_workspace();


-- ---------------------------------------------------------------------------
-- 4. 注册即开工作区
-- ---------------------------------------------------------------------------
-- 挂在 auth.users 上：任何方式建用户（前端注册 / 控制台手动建 / 管理员 API）都会自动开区。
-- 自托管没有 auth schema 时，这段由 db/security-selfhost.sql 替代，不跑本文件。
create or replace function app_provision_workspace() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into workspaces (owner_id, name)
  values (new.id, '我的工作区');
  return new;
end $$;

drop trigger if exists app_provision_workspace on auth.users;
create trigger app_provision_workspace
  after insert on auth.users
  for each row execute function app_provision_workspace();


-- ---------------------------------------------------------------------------
-- 5. 存量数据回填
-- ---------------------------------------------------------------------------
-- 存量用户（当前只有作者一个）补工作区
insert into workspaces (owner_id, name)
select u.id, '我的工作区'
  from auth.users u
 where not exists (select 1 from workspaces w where w.owner_id = u.id);

-- 存量域归属：只有在「全库恰好一个工作区」时才自动归过去，避免多租户误判
update domains d
   set workspace_id = w.id
  from workspaces w
 where d.workspace_id is null
   and (select count(*) from workspaces) = 1;


-- ---------------------------------------------------------------------------
-- 6. 表级权限
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant select, insert, update, delete on workspaces, workspace_members to authenticated;
    grant execute on function app_current_workspace() to authenticated;
    -- 兜底：不给 anon
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on workspaces, workspace_members from anon;
    revoke all on function app_current_workspace() from anon;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 7. 检查
-- ---------------------------------------------------------------------------
select
  (select count(*) from workspaces)        as workspaces,
  (select count(*) from workspace_members) as members,
  (select count(*) from domains where workspace_id is null) as orphan_domains;
