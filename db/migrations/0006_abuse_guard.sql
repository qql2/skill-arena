-- ============================================================================
-- 0006 · 防滥用：邀请制注册 + 邮箱域名黑名单 + 域名洪水限流 + 套餐额度
-- ============================================================================
-- 门槛问题：开放注册后，任何人都能用脚本批量建号，每个号一个工作区、3 个库、200 技巧，
-- 一个晚上就能把库和存储写满，还把 auth.users 塞成垃圾场。数据库层必须先立三道闸。
--
-- 三道闸：
--   1. 邀请码：没有有效邀请码 → auth.users 的 BEFORE INSERT 直接抛错，注册失败
--      （码是 20 位 hex，sha256 入库，按次核销，可设次数与过期）
--   2. 域名黑名单 + 洪水限流：一次性邮箱域名直接拒；同一邮箱域名 24h 内
--      免费邮箱最多 3 个号、其他域名最多 20 个
--   3. 套餐额度：free = 3 库 / 200 技巧 / 50 图；pro 放开。
--      额度用触发器卡在库里，不靠前端自觉（前端一定有人绕）
--
-- 幂等：create table if not exists / insert ... on conflict do nothing
-- 回滚：drop trigger app_signup_guard on auth.users; drop table signup_invites, signup_events,
--       blocked_email_domains, app_plan_limits cascade; drop trigger 三个 quota 触发器
-- 依赖：0001（workspaces）、0003（app_can_write_domain）、0004（storage 路径）
-- ============================================================================


-- ---------------------------------------------------------------------------
-- 0. pgcrypto（sha256 用）
-- ---------------------------------------------------------------------------
create extension if not exists pgcrypto with schema extensions;


-- ---------------------------------------------------------------------------
-- 1. 套餐额度
-- ---------------------------------------------------------------------------
create table if not exists app_plan_limits (
  plan           text primary key,
  max_domains    integer not null,
  max_techniques integer not null,
  max_images     integer not null
);

insert into app_plan_limits (plan, max_domains, max_techniques, max_images) values
  ('free',  3,   200,   50),
  ('pro',  50, 20000, 2000)
on conflict (plan) do update
  set max_domains    = excluded.max_domains,
      max_techniques = excluded.max_techniques,
      max_images     = excluded.max_images;

comment on table app_plan_limits is '套餐额度：free 限 3 库；额度在库层强制，不依赖前端';

create or replace function app_workspace_limit(p_ws uuid, p_kind text) returns integer
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case p_kind
           when 'domains'    then l.max_domains
           when 'techniques' then l.max_techniques
           when 'images'     then l.max_images
         end
    from workspaces w
    join app_plan_limits l on l.plan = w.plan
   where w.id = p_ws
$$;


-- ---------------------------------------------------------------------------
-- 2. 邮箱域名黑名单（一次性邮箱）
-- ---------------------------------------------------------------------------
create table if not exists blocked_email_domains (
  domain     text primary key,
  note       text,
  created_at timestamptz not null default now()
);

insert into blocked_email_domains (domain, note) values
  ('mailinator.com','一次性邮箱'),   ('guerrillamail.com','一次性邮箱'),
  ('10minutemail.com','一次性邮箱'), ('tempmail.com','一次性邮箱'),
  ('temp-mail.org','一次性邮箱'),     ('yopmail.com','一次性邮箱'),
  ('sharklasers.com','一次性邮箱'),   ('trashmail.com','一次性邮箱'),
  ('dispostable.com','一次性邮箱'),   ('getnada.com','一次性邮箱'),
  ('maildrop.cc','一次性邮箱'),       ('throwawaymail.com','一次性邮箱'),
  ('fakeinbox.com','一次性邮箱'),     ('mailnesia.com','一次性邮箱'),
  ('spamgourmet.com','一次性邮箱'),   ('mytemp.email','一次性邮箱'),
  ('moakt.com','一次性邮箱'),         ('emailondeck.com','一次性邮箱'),
  ('mintemail.com','一次性邮箱'),     ('burner.kiwi','一次性邮箱'),
  ('inboxkitten.com','一次性邮箱'),   ('33mail.com','一次性邮箱'),
  ('mailcatch.com','一次性邮箱'),     ('mohmal.com','一次性邮箱')
on conflict (domain) do nothing;


-- ---------------------------------------------------------------------------
-- 3. 邀请码
-- ---------------------------------------------------------------------------
create table if not exists signup_invites (
  id         uuid primary key default gen_random_uuid(),
  code_hash  text not null unique,          -- sha256(明文)，明文只在创建时返回一次
  label      text not null default '',
  max_uses   integer not null default 1 check (max_uses > 0),
  used_count integer not null default 0 check (used_count >= 0),
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

alter table signup_invites enable row level security;   -- 无策略：只有 definer 函数能碰

comment on table signup_invites is '邀请码：sha256 入库、按次核销；注册时由 app_signup_guard 消费';

-- 注册尝试流水（只记邮箱域名，不记完整邮箱）
create table if not exists signup_events (
  id           bigserial primary key,
  email_domain text not null,
  created_at   timestamptz not null default now()
);

create index if not exists signup_events_domain_time_idx
  on signup_events (email_domain, created_at desc);

alter table signup_events enable row level security;


-- ---------------------------------------------------------------------------
-- 4. 注册闸门（挂在 auth.users 的 BEFORE INSERT 上）
-- ---------------------------------------------------------------------------
-- 挂在 auth.users 而不是只在应用层校验：任何建号路径（前端注册 / 控制台 / 管理 API）
-- 都会过这里，前端被绕过也拦得住。管理员建号请用 arena_create_invite() 发一张运维码。
create or replace function app_signup_guard() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_email  text := lower(coalesce(new.email, ''));
  v_domain text;
  v_code   text;
  v_hash   text;
  v_id     uuid;
  v_recent integer;
  v_limit  integer;
begin
  v_domain := split_part(v_email, '@', 2);
  if v_domain = '' then
    raise exception '邮箱格式不对' using errcode = 'check_violation';
  end if;

  -- 4.1 一次性邮箱
  if exists (select 1 from blocked_email_domains b where b.domain = v_domain) then
    raise exception '这个邮箱域名不支持注册，请用常用邮箱' using errcode = 'check_violation';
  end if;

  -- 4.2 同域名洪水：免费邮箱域名更严
  v_limit := case
    when v_domain in ('qq.com','foxmail.com','163.com','126.com','yeah.net','sina.com',
                      'sohu.com','139.com','aliyun.com','gmail.com','outlook.com','hotmail.com','live.com')
      then 3
    else 20
  end;

  select count(*) into v_recent
    from signup_events e
   where e.email_domain = v_domain
     and e.created_at > now() - interval '24 hours';

  if v_recent >= v_limit then
    raise exception '这个邮箱域名今天注册次数已满，请明天再试或换一个邮箱' using errcode = 'check_violation';
  end if;

  -- 4.3 邀请码（原子核销，并发不会超发）
  v_code := nullif(btrim(coalesce(new.raw_user_meta_data ->> 'invite_code', '')), '');
  if v_code is null then
    raise exception '注册需要邀请码' using errcode = 'check_violation';
  end if;

  v_hash := encode(extensions.digest(v_code, 'sha256'), 'hex');

  update signup_invites i
     set used_count = i.used_count + 1
   where i.code_hash = v_hash
     and i.used_count < i.max_uses
     and (i.expires_at is null or i.expires_at > now())
  returning i.id into v_id;

  if v_id is null then
    raise exception '邀请码无效或已用完' using errcode = 'check_violation';
  end if;

  insert into signup_events (email_domain) values (v_domain);
  return new;
end $$;

drop trigger if exists app_signup_guard on auth.users;
create trigger app_signup_guard
  before insert on auth.users
  for each row execute function app_signup_guard();


-- ---------------------------------------------------------------------------
-- 5. 前端预检 + 运维发码
-- ---------------------------------------------------------------------------
-- 前端先用它给友好提示；真正的闸门是上面那个触发器。
create or replace function arena_check_invite(p_code text) returns table(valid boolean, remaining integer)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    coalesce((select true from signup_invites i
               where i.code_hash = encode(extensions.digest(btrim(coalesce(p_code,'')), 'sha256'), 'hex')
                 and i.used_count < i.max_uses
                 and (i.expires_at is null or i.expires_at > now())), false),
    coalesce((select (i.max_uses - i.used_count) from signup_invites i
               where i.code_hash = encode(extensions.digest(btrim(coalesce(p_code,'')), 'sha256'), 'hex')
                 and i.used_count < i.max_uses
                 and (i.expires_at is null or i.expires_at > now())), 0)
$$;

-- 发码：明文只在这里出现一次，之后库里只有 sha256
create or replace function arena_create_invite(
  p_label    text default '',
  p_max_uses integer default 1,
  p_days     integer default 30
) returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_code text := encode(extensions.gen_random_bytes(10), 'hex');
begin
  insert into signup_invites (code_hash, label, max_uses, expires_at)
  values (
    encode(extensions.digest(v_code, 'sha256'), 'hex'),
    coalesce(p_label, ''),
    greatest(coalesce(p_max_uses, 1), 1),
    case when coalesce(p_days, 0) > 0 then now() + make_interval(days => p_days) else null end
  );
  return v_code;
end $$;

-- 谁能调：预检给所有人（含未登录）；发码只给 service_role
revoke all on function arena_check_invite(text)  from public;
revoke all on function arena_create_invite(text, integer, integer) from public;
grant execute on function arena_check_invite(text) to anon, authenticated;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function arena_create_invite(text, integer, integer) to service_role;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 6. 额度触发器（库/技巧/图片）
-- ---------------------------------------------------------------------------
create or replace function domains_quota_guard() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ws  uuid := coalesce(new.workspace_id, app_current_workspace());
  v_lim integer;
  v_use integer;
begin
  if v_ws is null or app_is_service() then
    return new;   -- 没归属：交给 RLS 拒；service_role：运维/迁移放行
  end if;

  v_lim := app_workspace_limit(v_ws, 'domains');
  if v_lim is null then
    return new;
  end if;

  select count(*) into v_use from domains d where d.workspace_id = v_ws;
  if v_use >= v_lim then
    raise exception '当前套餐最多 % 个知识库，已达上限（升级 Pro 可放开）', v_lim
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists domains_quota_guard on domains;
create trigger domains_quota_guard
  before insert on domains
  for each row execute function domains_quota_guard();


create or replace function techniques_quota_guard() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ws  uuid;
  v_lim integer;
  v_use integer;
begin
  if new.domain_id is null or app_is_service() then
    return new;
  end if;

  select d.workspace_id into v_ws from domains d where d.id = new.domain_id;
  if v_ws is null then
    return new;
  end if;

  v_lim := app_workspace_limit(v_ws, 'techniques');
  if v_lim is null then
    return new;
  end if;

  select count(*) into v_use
    from techniques t
    join domains d on d.id = t.domain_id
   where d.workspace_id = v_ws;

  if v_use >= v_lim then
    raise exception '当前套餐最多 % 条技巧，已达上限（升级 Pro 可放开）', v_lim
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists techniques_quota_guard on techniques;
create trigger techniques_quota_guard
  before insert on techniques
  for each row execute function techniques_quota_guard();


-- ---------------------------------------------------------------------------
-- 7. 图片额度（桶里的对象按路径算归属）
-- ---------------------------------------------------------------------------
create or replace function app_object_domain(p_name text) returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  parts text[];
  v_dom text;
begin
  if p_name is null then
    return null;
  end if;
  parts := string_to_array(p_name, '/');
  if array_length(parts, 1) < 2 then
    return null;
  end if;

  if parts[1] = 'techniques' then
    begin
      select t.domain_id into v_dom from techniques t where t.id = parts[2]::uuid;
    exception when others then
      return null;
    end;
    return v_dom;
  elsif parts[1] = 'domains' then
    return parts[2];
  end if;
  return null;   -- refs/ 等历史路径：不属于任何库，也不占谁的额度
end $$;

create or replace function app_storage_quota_guard() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_dom text;
  v_ws  uuid;
  v_lim integer;
  v_use integer;
begin
  if new.bucket_id <> 'skill-arena' or app_is_service() then
    return new;
  end if;

  v_dom := app_object_domain(new.name);
  if v_dom is null then
    return new;
  end if;

  select d.workspace_id into v_ws from domains d where d.id = v_dom;
  if v_ws is null then
    return new;
  end if;

  v_lim := app_workspace_limit(v_ws, 'images');
  if v_lim is null then
    return new;
  end if;

  select count(*) into v_use
    from storage.objects o
   where o.bucket_id = 'skill-arena'
     and o.name like 'techniques/%'
     and app_object_domain(o.name) in (select d2.id from domains d2 where d2.workspace_id = v_ws);

  if v_use >= v_lim then
    raise exception '当前套餐最多 % 张图片，已达上限（升级 Pro 可放开）', v_lim
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists app_storage_quota_guard on storage.objects;
create trigger app_storage_quota_guard
  before insert on storage.objects
  for each row execute function app_storage_quota_guard();


-- ---------------------------------------------------------------------------
-- 8. 权限
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function app_workspace_limit(uuid, text) to authenticated;
    grant execute on function app_object_domain(text)         to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function app_workspace_limit(uuid, text) from anon;
  end if;
end $$;

notify pgrst, 'reload schema';


-- ---------------------------------------------------------------------------
-- 9. 检查
-- ---------------------------------------------------------------------------
select
  (select count(*) from app_plan_limits)        as plans,
  (select count(*) from blocked_email_domains)  as blocked_domains,
  (select count(*) from signup_invites)         as invites,
  (select count(*) from pg_trigger where tgname = 'app_signup_guard')        as signup_guard,
  (select count(*) from pg_trigger where tgname = 'domains_quota_guard')     as domain_quota,
  (select count(*) from pg_trigger where tgname = 'techniques_quota_guard')  as tech_quota,
  (select count(*) from pg_trigger where tgname = 'app_storage_quota_guard') as image_quota;
