-- ============================================================================
-- 兼容桩：让 Supabase 专属的 SQL（auth.users / auth.uid() / storage.*）能在裸 PostgreSQL 上执行
-- ============================================================================
-- 为什么需要：db/migrations/0001~0016 里有「auth.users 新增用户就建工作区」「storage 桶策略」
-- 这类 Supabase 平台的钩子。裸 PG 没有这些 schema，迁移会直接报错。
--
-- 这个文件只**造出这些对象的外形**，让迁移能跑通，不提供任何平台功能：
--   · auth.users 是空表，自托管单用户模式下不需要登录，没人往里写
--   · auth.uid() 读 request.jwt.claims，没开 JWT 时返回 null
--   · storage.buckets / objects 能让策略语句执行；但单用户模式关掉了 RLS，
--     图片上传这类功能需要自己接对象存储（或不用图片）
--
-- 顺序：必须在 db/schema.sql 之前执行。
-- ============================================================================

create schema if not exists auth;
create schema if not exists storage;
create schema if not exists extensions;

create extension if not exists pgcrypto;
alter extension pgcrypto set schema extensions;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin bypassrls;
  end if;
end $$;

-- auth.users：只为承接「新增用户 → 建工作区」的触发器定义
create table if not exists auth.users (
  id                 uuid primary key default gen_random_uuid(),
  email              text,
  email_confirmed_at timestamptz,
  raw_user_meta_data jsonb default '{}'::jsonb
);

-- auth.uid()：读 PostgREST 注入的 JWT 声明；没开 JWT 时是 null
create or replace function auth.uid() returns uuid
language sql stable as $$
  select (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid
$$;

-- storage：只为让桶策略语句能执行
create table if not exists storage.buckets (
  id                 text primary key,
  name               text,
  public             boolean default false,
  file_size_limit    bigint,
  allowed_mime_types text[]
);

create table if not exists storage.objects (
  id         uuid primary key default gen_random_uuid(),
  bucket_id  text references storage.buckets(id),
  name       text,
  owner      uuid,
  metadata   jsonb,
  created_at timestamptz default now()
);

create or replace function storage.foldername(name text) returns text[]
language sql immutable as $$ select string_to_array(name, '/') $$;
