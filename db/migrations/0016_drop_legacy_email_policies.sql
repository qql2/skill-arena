-- 0016_drop_legacy_email_policies.sql
-- ---------------------------------------------------------------------------
-- 清掉「邮箱白名单决定一切」的老 RLS 策略
--
-- 背景：0003 之后，表的访问改成「工作区归属」（app_can_read_domain /
--       app_can_write_domain）。但老模型留下的 <表>_auth / <表>_viewer_select
--       策略仍在库里，判定条件是 app_is_allowed()（邮箱 == 白名单里那一个）。
--       Postgres 的 permissive 策略是 OR 关系，于是：
--         · 白名单邮箱 → 绕过工作区隔离，读写所有人的数据
--         · 源码里还留着这个白名单的写死邮箱（开源/售卖前必须去掉）
--
-- 做法：把条件里带 app_is_allowed() / app_viewer_emails() 的策略全部 drop。
--       每张表 drop 完都检查还剩几条策略，剩 0 条就整体回滚 —— 避免误删后
--       某张表变成「谁都读不到」。
--
-- 幂等：pg_policies 里没有匹配项就空转。
-- 回滚：execute 'db/legacy/security-supabase-auth.sql' + 'db/legacy/security-viewer.sql'
--       （那会恢复老模型，只用于排查，不要在生产长期保留）
-- ---------------------------------------------------------------------------

do $$
declare
  p         record;
  affected  text[] := '{}';
  left_cnt  int;
  dropped   int := 0;
begin
  for p in
    select tablename, policyname
      from pg_policies
     where schemaname = 'public'
       and (
            policyname like '%\_viewer\_select' escape '\'
         or coalesce(qual, '') || coalesce(with_check, '') like '%app_is_allowed%'
         or coalesce(qual, '') || coalesce(with_check, '') like '%app_viewer_emails%'
       )
  loop
    execute format('drop policy if exists %I on public.%I', p.policyname, p.tablename);
    dropped := dropped + 1;
    affected := affected || p.tablename;

    select count(*) into left_cnt
      from pg_policies
     where schemaname = 'public' and tablename = p.tablename;

    if left_cnt = 0 then
      raise exception '表 % 的访问策略被清空了，已整体回滚', p.tablename;
    end if;
  end loop;

  if dropped = 0 then
    raise notice '0016：没有需要清理的老策略（新装库正常现象）';
  else
    raise notice '0016：清掉 % 条邮箱白名单策略，涉及 % 张表', dropped, array_length(affected, 1);
  end if;
end
$$;

-- 老的判定函数留着（0005 的存量迁移还要用 app_viewer_emails），
-- 但已无策略引用：不再影响任何读写。函数不存在（新装库）就跳过注释。
do $$
begin
  if to_regprocedure('public.app_is_allowed()') is not null then
    execute $c$comment on function app_is_allowed() is
      '历史遗留：邮箱白名单判定。0016 之后没有策略引用它，仅保留函数定义供回滚'$c$;
  end if;
end
$$;
