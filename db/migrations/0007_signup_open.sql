-- ===========================================================================
-- 0007_signup_open.sql · 注册闸门改成可开关 + 新号 24h 禁传图
-- ===========================================================================
-- 目的：把「邀请码」从硬编码改成配置项。等 Turnstile + 邮箱验证到位，
--       一条 update 就能开放注册，不用改代码、不用重新部署。
--
-- 为什么需要「新号限权」：邀请码关掉后，唯一还能拦住批量账号的就是
--       注册本身之外的成本。新号 24 小时内禁传图 —— 一个账号能造成的
--       存储占用从 50 张图降到 0，而正常用户第一天也不会立刻传图。
--
-- 幂等：create table if not exists / insert ... on conflict do nothing
-- 回滚：delete from app_settings where key in ('signup_invite_required','new_account_upload_lock_hours');
--       然后重新执行 db/migrations/0006_abuse_guard.sql（会恢复硬编码邀请码 + 去掉限权）
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 1. 配置表
-- ---------------------------------------------------------------------------
create table if not exists app_settings (
  key        text primary key,
  value      jsonb not null,
  note       text not null default '',
  updated_at timestamptz not null default now()
);

alter table app_settings enable row level security;   -- 无策略：只有 definer 函数能读

-- 默认值按「自建部署开箱可用」定：false = 不拦邀请码。
-- 已存在的库不受影响（on conflict do nothing）：托管线上实例另行显式置 true。
insert into app_settings (key, value, note) values
  ('signup_invite_required', 'false'::jsonb,
   '注册是否必须邀请码。默认 false（自建开箱可用）；要内测就置 true，再往 signup_invites 插码'),
  ('new_account_upload_lock_hours', '24'::jsonb,
   '新账号注册后多少小时内禁止上传图片（0 = 不限制）')
on conflict (key) do nothing;

comment on table app_settings is '运行时配置开关：改一行生效，不用改代码重新部署';


-- ---------------------------------------------------------------------------
-- 2. 读配置的小工具（definer，只有函数能读表）
-- ---------------------------------------------------------------------------
create or replace function app_setting_text(p_key text, p_default text) returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select case when jsonb_typeof(s.value) = 'string' then s.value #>> '{}'
                 else s.value::text end
       from app_settings s where s.key = p_key),
    p_default
  )
$$;

create or replace function app_setting_num(p_key text, p_default numeric) returns numeric
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select case when jsonb_typeof(s.value) = 'number' then (s.value #>> '{}')::numeric end
       from app_settings s where s.key = p_key),
    p_default
  )
$$;

create or replace function app_setting_bool(p_key text, p_default boolean) returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select case when jsonb_typeof(s.value) = 'boolean' then (s.value #>> '{}')::boolean end
       from app_settings s where s.key = p_key),
    p_default
  )
$$;

revoke all on function app_setting_text(text, text)      from public;
revoke all on function app_setting_num(text, numeric)    from public;
revoke all on function app_setting_bool(text, boolean)   from public;


-- ---------------------------------------------------------------------------
-- 3. 注册闸门：邀请码改成按配置生效，其余防线不变
-- ---------------------------------------------------------------------------
-- 关掉邀请码后仍然生效的三道：
--   · 一次性邮箱黑名单
--   · 同邮箱域名 24h 洪水限流
--   · signup_events 记账（限流靠它，关掉会瞎）
create or replace function app_signup_guard() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_email   text := lower(coalesce(new.email, ''));
  v_domain  text;
  v_code    text;
  v_hash    text;
  v_id      uuid;
  v_recent  integer;
  v_limit   integer;
  v_need    boolean;
begin
  v_domain := split_part(v_email, '@', 2);
  if v_domain = '' then
    raise exception '邮箱格式不对' using errcode = 'check_violation';
  end if;

  -- 3.1 一次性邮箱
  if exists (select 1 from blocked_email_domains b where b.domain = v_domain) then
    raise exception '这个邮箱域名不支持注册，请用常用邮箱' using errcode = 'check_violation';
  end if;

  -- 3.2 同域名洪水：免费邮箱域名更严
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

  -- 3.3 邀请码（只在开关打开时校验）
  v_need := app_setting_bool('signup_invite_required', true);

  if v_need then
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
  end if;

  insert into signup_events (email_domain) values (v_domain);
  return new;
end $$;

drop trigger if exists app_signup_guard on auth.users;
create trigger app_signup_guard
  before insert on auth.users
  for each row execute function app_signup_guard();


-- ---------------------------------------------------------------------------
-- 4. 前端读配置：注册页据此决定是否显示邀请码输入框
-- ---------------------------------------------------------------------------
create or replace function arena_signup_config() returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'invite_required',         app_setting_bool('signup_invite_required', true),
    'upload_lock_hours',       app_setting_num('new_account_upload_lock_hours', 24)::int
  )
$$;

revoke all on function arena_signup_config() from public;
grant execute on function arena_signup_config() to anon, authenticated;


-- ---------------------------------------------------------------------------
-- 4b. 改配置：只有 service_role / SQL 控制台能调
-- ---------------------------------------------------------------------------
-- 有了它，开关注册就不用进控制台点 SQL Editor，运维脚本也能直接翻。
create or replace function arena_set_setting(p_key text, p_value jsonb) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- 只认两种身份：带 service_role JWT 的请求，或直连数据库的超级用户（SQL 控制台）
  if not (app_is_service() or session_user in ('postgres', 'supabase_admin')) then
    raise exception '改配置需要 service_role' using errcode = 'insufficient_privilege';
  end if;

  if p_key not in ('signup_invite_required', 'new_account_upload_lock_hours') then
    raise exception '未知配置项：%', p_key using errcode = 'check_violation';
  end if;

  update app_settings
     set value = p_value, updated_at = now()
   where key = p_key;
  if not found then
    insert into app_settings (key, value, note) values (p_key, p_value, '');
  end if;

  return (select s.value from app_settings s where s.key = p_key);
end $$;

revoke all on function arena_set_setting(text, jsonb) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function arena_set_setting(text, jsonb) to service_role;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 5. 新号 24h 禁传图（存储层强制）
-- ---------------------------------------------------------------------------
-- 老账号一行 SQL 都不用改；service_role（运维/CI）不受限。
-- 前端拿到的是 500 DatabaseError，需要在界面上兜一句人话。
create or replace function app_storage_quota_guard() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_dom   text;
  v_ws    uuid;
  v_lim   integer;
  v_use   integer;
  v_lockh numeric;
  v_uid   uuid;
  v_age   interval;
begin
  if new.bucket_id <> 'skill-arena' or app_is_service() then
    return new;
  end if;

  -- 5.1 新号限权：注册后 N 小时内不许传图
  v_lockh := app_setting_num('new_account_upload_lock_hours', 24);
  v_uid   := auth.uid();
  if v_lockh > 0 and v_uid is not null then
    select now() - u.created_at into v_age from auth.users u where u.id = v_uid;
    if v_age is not null
       and v_age < make_interval(hours => v_lockh::int) then
      raise exception '新账号 %.0f 小时内暂不能上传图片（防滥用），先录文字技巧', v_lockh
        using errcode = 'check_violation';
    end if;
  end if;

  -- 5.2 套餐图片额度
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
-- 5b. 前端预检自己的限额（避免上传到一半才收到 500 DatabaseError）
-- ---------------------------------------------------------------------------
create or replace function arena_my_limits() returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid   uuid := auth.uid();
  v_lock  numeric;
  v_age   interval;
  v_ws    uuid;
  v_used  integer := 0;
  v_max   integer;
begin
  if v_uid is null then
    return jsonb_build_object('signed_in', false);
  end if;

  select now() - u.created_at into v_age from auth.users u where u.id = v_uid;
  v_lock := app_setting_num('new_account_upload_lock_hours', 24);

  select m.workspace_id into v_ws
    from workspace_members m where m.user_id = v_uid
   order by m.created_at limit 1;

  if v_ws is not null then
    v_max := app_workspace_limit(v_ws, 'images');
    select count(*) into v_used
      from storage.objects o
     where o.bucket_id = 'skill-arena'
       and o.name like 'techniques/%'
       and app_object_domain(o.name) in (select d.id from domains d where d.workspace_id = v_ws);
  end if;

  return jsonb_build_object(
    'signed_in',      true,
    'upload_locked',  v_lock > 0 and v_age is not null and v_age < make_interval(hours => v_lock::int),
    'lock_hours',     v_lock::int,
    'unlock_in_min',  case when v_lock > 0 and v_age < make_interval(hours => v_lock::int)
                           then ceil(extract(epoch from (make_interval(hours => v_lock::int) - v_age)) / 60)
                           else 0 end,
    'images_used',    v_used,
    'images_max',     v_max
  );
end $$;

revoke all on function arena_my_limits() from public;
grant execute on function arena_my_limits() to authenticated;


notify pgrst, 'reload schema';


-- ---------------------------------------------------------------------------
-- 6. 检查
-- ---------------------------------------------------------------------------
select
  (select count(*) from app_settings)                                     as settings,
  app_setting_bool('signup_invite_required', true)                       as invite_required,
  app_setting_num('new_account_upload_lock_hours', 24)                   as upload_lock_hours,
  (select count(*) from pg_trigger where tgname = 'app_signup_guard')    as signup_guard,
  (select count(*) from pg_trigger where tgname = 'app_storage_quota_guard') as image_guard,
  arena_signup_config()                                                  as public_config;
