-- ============================================================================
-- 0019 · 建库权限修复（账号身份必须能建库）
-- ============================================================================
-- 背景：CLI 交互测试报告第 4 条记录 —— 账号令牌执行
--       `saa domain-add --name 'QA第二库' --id qa2_98324` 返回 HTTP 403 / 42501，
--       测试者据此判定「domains 只允许 service_role 写，账号令牌被 RLS 拦下，
--       行为本身正确」。产品结论不接受这个判断：登录用户理应能在自己的工作区里建库
--       （0003 的 domains_insert 策略本来就是这么设计的），不能修文档了事。
--
-- 本迁移做三件事，全部幂等，可重复执行：
--   1. 收敛表级授权：确保 authenticated 对 domains 有 insert/update 等权限，
--      防止线上曾被收紧（或缺 grant）导致 42501。
--   2. 兜住「没有工作区」的账号：新增 app_ensure_workspace()，在没有任何
--      workspace_members 记录时按 owner_id 补区或直接建区，保证
--      domains_assign_workspace() 一定能取到一个自己当 owner 的工作区。
--      —— 这是 42501 在策略正确时唯一还能成立的路径：workspace_id 为 null，
--      domains_insert 的 with check 匹配不到成员行。
--   3. 重建 domains 的四条策略（read/insert/write/delete），与 0003 语义一致，
--      把线上可能残留的旧策略（for all to service_role 之类）显式覆盖掉。
--
-- 回滚：drop function app_ensure_workspace(uuid);
--       create or replace function domains_assign_workspace() ... 回到 0001 版本；
--       策略回滚等同重跑 0003。
-- 依赖：0001（workspaces / workspace_members / domains.workspace_id）、
--       0003（app_can_read_domain / app_can_write_domain）、0006（配额守卫，与本文件无冲突）
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. 表级授权：authenticated 能写 domains（策略仍然是唯一的真正边界）
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on domains to authenticated;


-- ---------------------------------------------------------------------------
-- 2. 保证「已登录用户一定有一个自己是 owner 的工作区」
-- ---------------------------------------------------------------------------
-- security definer：内部要读写 workspaces / workspace_members，这两张表本身有 RLS。
create or replace function app_ensure_workspace(p_user uuid default auth.uid())
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v uuid;
begin
  if p_user is null then
    return null;
  end if;

  -- 已经是某个工作区的成员：直接用最早加入的那个（与 app_current_workspace 口径一致）
  select m.workspace_id into v
    from workspace_members m
   where m.user_id = p_user
   order by m.created_at, m.workspace_id
   limit 1;
  if v is not null then
    return v;
  end if;

  -- 有自己名下的工作区但没有成员记录（触发器未生效 / 迁移期数据）：补成员记录
  select w.id into v
    from workspaces w
   where w.owner_id = p_user
   order by w.created_at
   limit 1;
  if v is not null then
    insert into workspace_members (workspace_id, user_id, role)
    values (v, p_user, 'owner')
    on conflict (workspace_id, user_id) do update set role = 'owner';
    return v;
  end if;

  -- 什么都没有：现开一个（workspaces_owner_member 触发器会再补一次 owner 成员，幂等）
  insert into workspaces (owner_id, name) values (p_user, '我的工作区')
  returning id into v;

  insert into workspace_members (workspace_id, user_id, role)
  values (v, p_user, 'owner')
  on conflict (workspace_id, user_id) do update set role = 'owner';

  return v;
end $$;

comment on function app_ensure_workspace(uuid) is
  '取当前用户的工作区，没有就补一个（幂等）。用于建库前兜住无区账号。';

revoke all on function app_ensure_workspace(uuid) from public;
grant execute on function app_ensure_workspace(uuid) to authenticated, service_role;


-- ---------------------------------------------------------------------------
-- 3. 建库时 workspace_id 取不到 → 自动开通后再取
-- ---------------------------------------------------------------------------
create or replace function domains_assign_workspace() returns trigger
language plpgsql
as $$
begin
  if new.workspace_id is null then
    new.workspace_id := coalesce(app_current_workspace(), app_ensure_workspace(auth.uid()));
  end if;
  return new;
end $$;

drop trigger if exists domains_assign_workspace on domains;
create trigger domains_assign_workspace
  before insert on domains
  for each row execute function domains_assign_workspace();


-- ---------------------------------------------------------------------------
-- 4. 重建 domains 策略（语义 = 0003，覆盖线上任何旧策略残留）
-- ---------------------------------------------------------------------------
alter table domains enable row level security;

drop policy if exists domains_auth   on domains;  -- 更早版本的全表策略
drop policy if exists domains_read   on domains;
drop policy if exists domains_insert on domains;
drop policy if exists domains_write  on domains;
drop policy if exists domains_delete on domains;

create policy domains_read on domains
  for select to authenticated
  using (app_can_read_domain(id));

create policy domains_insert on domains
  for insert to authenticated
  with check (exists (
    select 1 from workspace_members m
     where m.workspace_id = domains.workspace_id
       and m.user_id = auth.uid()
       and m.role in ('owner','member')
  ));

create policy domains_write on domains
  for update to authenticated
  using (app_can_write_domain(id)) with check (app_can_write_domain(id));

create policy domains_delete on domains
  for delete to authenticated
  using (app_can_write_domain(id));


-- ---------------------------------------------------------------------------
-- 5. 自检：把结论打出来，便于部署后立刻确认
-- ---------------------------------------------------------------------------
do $$
declare
  v_pol  text;
  v_grant boolean;
  v_no_ws integer;
begin
  select string_agg(polname || '[' || cmd || ']', ', ' order by polname) into v_pol
    from pg_policies
   where schemaname = 'public' and tablename = 'domains';

  select exists (
    select 1 from information_schema.role_table_grants
     where table_schema = 'public' and table_name = 'domains'
       and grantee = 'authenticated' and privilege_type = 'INSERT'
  ) into v_grant;

  select count(*) into v_no_ws
    from auth.users u
   where not exists (select 1 from workspace_members m where m.user_id = u.id);

  raise notice 'domains 策略：%', coalesce(v_pol, '(无)');
  raise notice 'authenticated 有 INSERT 授权：%', v_grant;
  raise notice '尚无工作区的账号数：%（下次登录/建库时自动补）', v_no_ws;
end $$;

notify pgrst, 'reload schema';
