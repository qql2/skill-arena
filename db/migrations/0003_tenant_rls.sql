-- ============================================================================
-- 0003 · 按工作区做行级隔离（替换邮箱白名单）
-- ============================================================================
-- 前两版：0001 加了工作区，0002 让所有业务表都有 domain_id 可直接判定。
-- 本文件把 21 条「对邮箱比大小」的策略换成「按域归属判定」，并收紧 definer 函数。
--
-- 判定模型：
--   读 = 我是该域所属工作区的成员（owner / member / viewer 都行）
--   写 = 我是该域所属工作区的 owner / member（viewer 只读）
--   service_role = 全放行（AI 通道 saa 走这条，内部仍受业务校验约束）
--
-- 幂等：policy 先 drop 后建；函数 create or replace
-- 回滚：重新执行 db/security-supabase-auth.sql（会 drop 本文件的策略并恢复白名单策略）
-- 依赖：0001、0002
-- ============================================================================


-- ---------------------------------------------------------------------------
-- 1. 判定函数
-- ---------------------------------------------------------------------------
-- security definer 的原因：内部要读 domains / workspace_members，两张表自己也有 RLS，
-- 不以 definer 跑会递归或恒为假。search_path 固定，防注入。
create or replace function app_can_read_domain(p_domain_id text) returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  ok boolean;
begin
  if p_domain_id is null then
    return false;
  end if;
  if app_is_service() then
    return true;
  end if;
  select exists (
    select 1
      from domains d
      join workspace_members m on m.workspace_id = d.workspace_id
     where d.id = p_domain_id
       and m.user_id = auth.uid()
  ) into ok;
  return coalesce(ok, false);
end $$;

create or replace function app_can_write_domain(p_domain_id text) returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  ok boolean;
begin
  if p_domain_id is null then
    return false;
  end if;
  if app_is_service() then
    return true;
  end if;
  select exists (
    select 1
      from domains d
      join workspace_members m on m.workspace_id = d.workspace_id
     where d.id = p_domain_id
       and m.user_id = auth.uid()
       and m.role in ('owner','member')
  ) into ok;
  return coalesce(ok, false);
end $$;

-- service_role 识别：CLI 用 service_role 直连，不能因为 auth.uid() 为空被挡在外面
create or replace function app_is_service() returns boolean
language plpgsql
stable
as $$
declare
  r text;
begin
  r := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    ''
  );
  return r = 'service_role';
end $$;

comment on function app_can_read_domain(text)  is '当前用户能否读该知识库（成员即可）';
comment on function app_can_write_domain(text) is '当前用户能否写该知识库（owner/member；service_role 放行）';
comment on function app_is_service()           is '当前请求是否 service_role（AI 通道用）';


-- ---------------------------------------------------------------------------
-- 2. 开启 RLS（工作区两张表此前没开）
-- ---------------------------------------------------------------------------
alter table workspaces        enable row level security;
alter table workspace_members enable row level security;

alter table domains          enable row level security;
alter table tags             enable row level security;
alter table techniques       enable row level security;
alter table battles          enable row level security;
alter table technique_parts  enable row level security;
alter table ratings          enable row level security;
alter table excluded_combos  enable row level security;
alter table pair_flags       enable row level security;
alter table review_cards     enable row level security;
alter table review_logs      enable row level security;

-- 视图必须以调用者权限执行，否则视图 owner 会绕过底表 RLS 把所有人的数据都吐出来
alter view leaderboard            set (security_invoker = on);
alter view scenario_stats         set (security_invoker = on);
alter view technique_rating_stats set (security_invoker = on);
alter view tag_usage_stats        set (security_invoker = on);
alter view domain_stats           set (security_invoker = on);


-- ---------------------------------------------------------------------------
-- 3. 换策略：先清掉邮箱白名单那一套
-- ---------------------------------------------------------------------------
drop policy if exists domains_auth          on domains;
drop policy if exists tags_auth             on tags;
drop policy if exists techniques_auth       on techniques;
drop policy if exists battles_auth          on battles;
drop policy if exists technique_parts_auth  on technique_parts;
drop policy if exists ratings_auth          on ratings;
drop policy if exists excluded_combos_auth  on excluded_combos;
drop policy if exists pair_flags_auth       on pair_flags;
drop policy if exists review_cards_auth     on review_cards;
drop policy if exists review_logs_auth      on review_logs;
drop policy if exists domains_viewer        on domains;
drop policy if exists tags_viewer           on tags;
drop policy if exists techniques_viewer     on techniques;
drop policy if exists battles_viewer        on battles;
drop policy if exists technique_parts_viewer on technique_parts;
drop policy if exists ratings_viewer        on ratings;
drop policy if exists excluded_combos_viewer on excluded_combos;

-- 工作区本身
drop policy if exists workspaces_read   on workspaces;
drop policy if exists workspaces_update on workspaces;
drop policy if exists wm_read           on workspace_members;

create policy workspaces_read on workspaces
  for select to authenticated
  using (exists (
    select 1 from workspace_members m
     where m.workspace_id = workspaces.id and m.user_id = auth.uid()
  ));

create policy workspaces_update on workspaces
  for update to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());

create policy wm_read on workspace_members
  for select to authenticated
  using (user_id = auth.uid());

-- 知识库：读按成员、写按角色；新建按「即将落到的那个工作区」判（行还不存在，不能查自身）
drop policy if exists domains_read   on domains;
drop policy if exists domains_insert on domains;
drop policy if exists domains_write  on domains;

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

drop policy if exists domains_delete on domains;
create policy domains_delete on domains
  for delete to authenticated
  using (app_can_write_domain(id));


-- ---------------------------------------------------------------------------
-- 4. 业务表：一张表两条策略（读 / 写），全部走 domain_id 一列等值
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array[
    'tags', 'techniques', 'battles', 'pair_flags', 'review_cards', 'review_logs',
    'technique_parts', 'ratings', 'excluded_combos'
  ] loop
    execute format('drop policy if exists %I_read on %I', t, t);
    execute format('drop policy if exists %I_write on %I', t, t);
    execute format(
      'create policy %I_read on %I for select to authenticated using (app_can_read_domain(domain_id))',
      t, t);
    execute format(
      'create policy %I_write on %I for all to authenticated using (app_can_write_domain(domain_id)) with check (app_can_write_domain(domain_id))',
      t, t);
  end loop;
end $$;


-- ---------------------------------------------------------------------------
-- 5. 收紧 security definer 函数
-- ---------------------------------------------------------------------------
-- 这些函数绕过 RLS。默认 EXECUTE 授予 PUBLIC，等于任何登录用户都能重建全库积分。
revoke all on function arena_recompute_scenario(text, text) from public;
revoke all on function arena_rebuild_all_ratings()         from public;
revoke all on function arena_bump_pair_flag(uuid, uuid, text) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function arena_recompute_scenario(text, text) from anon;
    revoke all on function arena_rebuild_all_ratings() from anon;
    revoke all on function arena_bump_pair_flag(uuid, uuid, text) from anon;
  end if;
end $$;

-- 组合避让 +1：加租户校验（原来只校验技巧存在，不校验归属）
create or replace function arena_bump_pair_flag(p_a uuid, p_b uuid, p_scenario_key text)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_dom   text;
  v_count integer;
begin
  if p_a is null or p_b is null or p_a = p_b then
    raise exception '组合避让需要两个不同的技巧' using errcode = 'check_violation';
  end if;
  if btrim(coalesce(p_scenario_key, '')) = '' then
    raise exception '组合避让必须指定场景' using errcode = 'check_violation';
  end if;

  select domain_id into v_dom from techniques where id = p_a;
  if v_dom is null then
    raise exception '技巧不存在：%', p_a using errcode = 'foreign_key_violation';
  end if;

  -- 租户校验：与 RLS 同一套判定
  if not app_can_write_domain(v_dom) then
    raise exception '无权操作该知识库' using errcode = 'insufficient_privilege';
  end if;

  insert into pair_flags as pf (domain_id, a_id, b_id, scenario_key, skip_count)
  values (v_dom, least(p_a, p_b), greatest(p_a, p_b), p_scenario_key, 1)
  on conflict (domain_id, a_id, b_id, scenario_key) do update
    set skip_count = pf.skip_count + 1
  returning pf.skip_count into v_count;

  return v_count;
end $$;


-- ---------------------------------------------------------------------------
-- 6. 表级权限
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant usage on schema public to authenticated;
    grant select, insert, update, delete
      on domains, tags, techniques, battles, technique_parts, ratings,
         excluded_combos, pair_flags, review_cards, review_logs,
         workspaces, workspace_members
      to authenticated;
    grant usage, select on sequence review_logs_id_seq to authenticated;
    grant select
      on leaderboard, scenario_stats, technique_rating_stats, tag_usage_stats, domain_stats
      to authenticated;
    grant execute on function app_can_read_domain(text), app_can_write_domain(text) to authenticated;
    grant execute on function arena_bump_pair_flag(uuid, uuid, text) to authenticated;
  end if;

  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all
      on domains, tags, techniques, battles, technique_parts, ratings,
         excluded_combos, pair_flags, review_cards, review_logs,
         workspaces, workspace_members
      from anon;
    revoke all
      on leaderboard, scenario_stats, technique_rating_stats, tag_usage_stats, domain_stats
      from anon;
    revoke all on function app_can_read_domain(text), app_can_write_domain(text) from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete
      on domains, tags, techniques, battles, technique_parts, ratings,
         excluded_combos, pair_flags, review_cards, review_logs,
         workspaces, workspace_members
      to service_role;
    grant usage, select on sequence review_logs_id_seq to service_role;
    grant execute on function arena_bump_pair_flag(uuid, uuid, text) to service_role;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 7. 检查
-- ---------------------------------------------------------------------------
select tablename, policyname, cmd, roles::text
  from pg_policies
 where schemaname = 'public'
 order by tablename, policyname;
