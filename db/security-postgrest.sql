-- ============================================================================
-- 单用户自托管 · 匿名角色放行（裸 PostgreSQL + PostgREST）
-- ============================================================================
-- 给谁用：自己一台机器、一个数据库、一个人用。没有登录、没有多用户。
--
-- 不要用的情况：多人共用、对外提供服务。那时请走 Supabase 登录模式，
--   靠 RLS 按 auth.uid() 判归属，**绝不能**执行本文件（它会把 RLS 关掉）。
--
-- 前置（按顺序执行）：
--   psql "$DATABASE_URL" -f db/schema.sql
--   psql "$DATABASE_URL" -f db/migrations/0001_workspaces.sql   -- 一直到 0016，按序号
--   psql "$DATABASE_URL" -f db/security-postgrest.sql          -- 本文件
--
-- 做了什么：
--   1. 建 web_anon 角色（不能登录，只能被 PostgREST 借用来执行查询）
--   2. 给它 public schema 下的读写权限
--   3. 关掉所有表的 RLS —— 因为 RLS 靠 auth.uid() 判归属，裸 PG 没有登录态，
--      开着就等于「谁都读不到」，单用户模式下没有意义
--
-- 幂等：可重复执行。
-- 反向操作：db/RESET-DANGER.sql（会删数据，只在前述环境用）
-- ============================================================================

-- 1. 角色 -------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'web_anon') then
    create role web_anon nologin;
  end if;
end $$;

grant usage on schema public to web_anon;

-- 2. 权限 -------------------------------------------------------------------
grant select, insert, update, delete on all tables    in schema public to web_anon;
grant usage, select                     on all sequences in schema public to web_anon;

-- 以后新建的表也自动授权（本会话有效，写进默认权限，后续新建对象继承）
alter default privileges in schema public
  grant select, insert, update, delete on tables to web_anon;
alter default privileges in schema public
  grant usage, select on sequences to web_anon;

-- 3. 关 RLS -----------------------------------------------------------------
-- 逐表处理，避免漏掉后来新增的表；缺表不报错。
do $$
declare
  t text;
begin
  for t in
    select tablename from pg_tables
    where schemaname = 'public'
      and rowsecurity = true
  loop
    execute format('alter table public.%I disable row level security', t);
    raise notice '已关闭 RLS：%', t;
  end loop;
end $$;

-- 4. 让 PostgREST 借用的角色能看见这些表 -------------------------------------
-- （schema 权限已给；这里补上「未来表」的可见性，PostgREST 启动时会重载 schema cache）
comment on schema public is 'Skill Arena 单用户自托管模式：anon 全放行';
