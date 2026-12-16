-- 0009_unconfirmed_cleanup.sql
-- 清掉「注册了但 7 天没点确认邮件」的僵尸账号
-- ---------------------------------------------------------------------------
-- 背景：注册时 auth.users 的 AFTER INSERT 触发器会立刻开工作区（为了「注册完进去就有库」）。
-- 邮箱确认关掉后（mailer_autoconfirm=false），脚本批量注册会产生一堆没人用的空工作区，
-- 白占额度、也污染统计。
--
-- 策略：不改成「确认后才开区」（那会把开区逻辑拆成两处，容易出坑），
-- 而是加一个每天 03:20 UTC 的清扫任务：
--   · 只删 email_confirmed_at is null 且超过 7 天的
--   · 工作区只删「全部成员都在这批僵尸里」的，共用工作区一律不碰
--   · domains 及其下游全部 ON DELETE CASCADE，跟着工作区一起走
--
-- 回滚：
--   select cron.unschedule('arena-purge-unconfirmed');
--   drop function if exists app_purge_unconfirmed_users(int);

create or replace function app_purge_unconfirmed_users(p_days int default 7)
returns table (users_deleted int, workspaces_deleted int)
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_users uuid[];
  v_ws uuid[];
begin
  select coalesce(array_agg(id), '{}') into v_users
  from auth.users
  where email_confirmed_at is null
    and created_at < now() - make_interval(days => greatest(p_days, 1));

  if cardinality(v_users) = 0 then
    return query select 0, 0;
    return;
  end if;

  select coalesce(array_agg(w.id), '{}') into v_ws
  from workspaces w
  where exists (
          select 1 from workspace_members m
          where m.workspace_id = w.id and m.user_id = any(v_users))
    and not exists (
          select 1 from workspace_members m
          where m.workspace_id = w.id and m.user_id <> all(v_users));

  delete from workspaces where id = any(v_ws);
  delete from auth.users where id = any(v_users);

  return query select cardinality(v_users), cardinality(v_ws);
end;
$$;

revoke all on function app_purge_unconfirmed_users(int) from public, anon, authenticated;
grant execute on function app_purge_unconfirmed_users(int) to service_role;

-- 定时任务：每天 03:20 UTC（北京时间 11:20）
-- pg_cron 只有 Supabase / 装了该扩展的库才有。自建裸 Postgres 上装不上也不算错：
-- 降级成提示，清扫函数照样建好了，交给外部 cron 调即可。
do $$
begin
  begin
    execute 'create extension if not exists pg_cron';
  exception when others then
    raise notice 'pg_cron 不可用（%）：已跳过定时任务，请用外部 cron 每天执行 select public.app_purge_unconfirmed_users(7)', sqlerrm;
    return;
  end;

  begin
    if exists (select 1 from cron.job where jobname = 'arena-purge-unconfirmed') then
      perform cron.unschedule('arena-purge-unconfirmed');
    end if;
    perform cron.schedule(
      'arena-purge-unconfirmed',
      '20 3 * * *',
      $cron$select public.app_purge_unconfirmed_users(7)$cron$
    );
  exception when others then
    raise notice 'pg_cron 已装但排程失败（%）：请手工执行 select public.app_purge_unconfirmed_users(7)', sqlerrm;
  end;
end;
$$;
