-- ============================================================================
-- 0005 · 存量「只读访客」并入工作区成员（生产迁移用）
-- ============================================================================
-- ⚠️ 只在「已有存量数据的老库」上有意义；新装库跑它是空转（会 notice 后跳过）。
-- 背景：老模型用邮箱白名单做只读访客（db/security-viewer.sql）：
--         · *_auth          for all    —— 白名单邮箱读写全库
--         · *_viewer_select for select  —— viewer 邮箱只读全库
--       新模型（0003）改成「按工作区归属」，没有「看别人库」这个概念，只剩
--       workspace_members.role='viewer'（读得到、写不了）。本文件把前者翻译成后者。
--
-- 为什么必须在生产上单独跑一次：0001 的回填逻辑是「全库只有一个工作区时才自动归属」，
-- 生产上有两个 auth 用户（作者 + viewer），0001 会建出两个工作区而域全部挂空 →
-- 迁移后作者自己也看不到数据。这里补上显式归属，且**认主时排除访客**，
-- 否则会把作者的全部知识库挂到访客的工作区上。
--
-- 幂等：先删后建 / on conflict / 只在无域时删空工作区
-- 回滚：把 viewer 成员删掉、域 workspace_id 置 null、重跑 db/security-viewer.sql
-- 依赖：0001、0002、0003、0004
-- ============================================================================


-- ---------------------------------------------------------------------------
-- 1. 清掉老策略残渣 + 认主 + 搬迁
-- ---------------------------------------------------------------------------
-- 老文件建的策略名是 `<表>_viewer_select`，0003 只 drop 了 `<表>_viewer`，
-- 生产上会剩 7 条；它们按邮箱放行全库读取，留着等于多租户隔离被绕过。
do $$
declare
  v_emails   text[] := array[]::text[];
  v_primary  uuid;
  v_uid      uuid;
  v_domains  integer;
  v_viewers  integer := 0;
  r          record;
begin
  -- 老策略残渣
  for r in
    select policyname, tablename
      from pg_policies
     where schemaname = 'public'
       and policyname like '%\_viewer\_select' escape '\'
  loop
    execute format('drop policy if exists %I on %I', r.policyname, r.tablename);
  end loop;

  -- 老访客邮箱（只在跑过 security-viewer.sql 的库上存在）
  if to_regprocedure('public.app_viewer_emails()') is not null then
    execute 'select app_viewer_emails()' into v_emails;
  end if;

  -- 认主：域最多的、且主人不是访客的工作区；域数并列取创建最早
  select w.id into v_primary
    from workspaces w
    left join auth.users u on u.id = w.owner_id
   where coalesce(lower(u.email), '') <> all (
           select lower(e) from unnest(v_emails) e
         )
   order by (select count(*) from domains d where d.workspace_id = w.id) desc,
            w.created_at,
            w.id
   limit 1;

  -- 兜底：全是访客的极端情况，退回「域最多的工作区」
  if v_primary is null then
    select w.id into v_primary
      from workspaces w
     order by (select count(*) from domains d where d.workspace_id = w.id) desc,
              w.created_at,
              w.id
     limit 1;
  end if;

  -- 空库（新装）没有工作区可归属，属于正常情况：0001 会在首个用户注册时建工作区。
  -- 早期版本在这里 raise exception，导致新装按「迁移升序全跑」直接失败。
  if v_primary is null then
    raise notice '0005 跳过：库里还没有工作区（新装正常现象，等第一个用户确认邮箱后 0013 会自动建）';
    return;
  end if;

  -- 无主的域全部挂到主工作区
  update domains d
     set workspace_id = v_primary
   where d.workspace_id is null;
  get diagnostics v_domains = row_count;

  -- 老访客 → 主工作区的只读成员
  for v_uid in
    select u.id
      from auth.users u
     where lower(u.email) in (select lower(e) from unnest(v_emails) e)
  loop
    insert into workspace_members (workspace_id, user_id, role)
    values (v_primary, v_uid, 'viewer')
    on conflict (workspace_id, user_id) do update
      set role = case when workspace_members.role = 'owner' then 'owner' else 'viewer' end;

    -- 访客自己那个空工作区删掉，否则前端会出现一个空库让人困惑；有数据就不动
    delete from workspaces w
     where w.owner_id = v_uid
       and w.id <> v_primary
       and not exists (select 1 from domains d where d.workspace_id = w.id);

    v_viewers := v_viewers + 1;
  end loop;

  raise notice '主工作区 %：归入 % 个知识库，迁移 % 个访客', v_primary, v_domains, v_viewers;
end $$;


comment on table workspace_members is
  '工作区成员：owner 全权、member 读写、viewer 只读；V1 一人一区，访客由 0005 迁入';


-- ---------------------------------------------------------------------------
-- 2. 让 PostgREST 立刻重载 schema（否则新表/新列在 API 上 404 直到下次重启）
-- ---------------------------------------------------------------------------
notify pgrst, 'reload schema';


-- ---------------------------------------------------------------------------
-- 3. 检查
-- ---------------------------------------------------------------------------
select
  (select count(*) from workspaces)                                 as workspaces,
  (select count(*) from workspace_members where role = 'owner')     as owners,
  (select count(*) from workspace_members where role = 'viewer')    as viewers,
  (select count(*) from domains where workspace_id is null)         as orphan_domains,
  (select count(*) from techniques where domain_id is null)         as orphan_techniques,
  (select count(*) from ratings where domain_id is null)            as orphan_ratings,
  (select count(*) from technique_parts where domain_id is null)    as orphan_parts,
  (select count(*) from excluded_combos where domain_id is null)    as orphan_excluded;
