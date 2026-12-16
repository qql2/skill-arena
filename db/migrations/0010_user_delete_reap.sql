-- 0010_user_delete_reap.sql
-- 用户被后台删掉后，回收他独占的空工作区
-- ---------------------------------------------------------------------------
-- 问题：workspaces.owner_id 没有外键指向 auth.users，所以从控制台/admin API 删用户
-- 会留下一间没人认领的空房（2026-12-12 用 admin API 删测试用户时出现过）。
-- 0009 的定时清扫只处理「未确认邮箱」的僵尸，处理不了这种。
--
-- 做法：auth.users 上挂 AFTER DELETE 触发器 —— 删完用户，把「成员已空 或 成员全都不存在了
-- 且目录为空」的工作区删掉。有数据的库一律不碰（宁可留空房，不能误删内容）。
--
-- 回滚：
--   drop trigger if exists app_reap_workspace on auth.users;
--   drop function if exists app_reap_workspace();

create or replace function app_reap_workspace()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  -- 成员表里指向已不存在用户的脏行先清掉
  delete from workspace_members m
  where not exists (select 1 from auth.users u where u.id = m.user_id);

  -- 再删没有任何成员、且目录为空的工作区
  delete from workspaces w
  where not exists (select 1 from workspace_members m where m.workspace_id = w.id)
    and not exists (select 1 from domains d where d.workspace_id = w.id);

  return null;
end;
$$;

revoke all on function app_reap_workspace() from public, anon, authenticated;

drop trigger if exists app_reap_workspace on auth.users;
create trigger app_reap_workspace
  after delete on auth.users
  for each statement
  execute function app_reap_workspace();
