-- 0012_captcha_flag.sql
-- ---------------------------------------------------------------------------
-- 把「注册要不要过人机验证」做成运行时开关
--
-- 为什么需要：
--   前端原先用编译期常量（VITE_TURNSTILE_SITE_KEY 是否存在）决定是否渲染
--   Turnstile 并要求 token。但服务端的 security_captcha_enabled 可以在控制台
--   随时改，两边一不同步就会死锁：
--     服务端关 → 前端还非要 token → 用户点注册永远只看到「先完成人机验证」
--     服务端开 → 前端没渲染 → 同样卡死
--   2026-12-12 自动化验收时正好踩中这个死锁。
--
-- 现在：前端从 arena_signup_config() 读 captcha_required，与 invite_required
--       同一套机制，改一行 SQL 即可切换，不用发版。
--
-- 注意：这个开关只影响「前端是否显示并要求验证」，真正拦截仍在 Supabase
--       的 security_captcha_enabled。两处要一起改：
--         captcha_required=false 必须同时关 Supabase 的 captcha，
--         否则前端放行、服务端 400（用户会看到「人机验证失败」）。
-- ---------------------------------------------------------------------------

-- 1. 默认值：关。自建部署没配 Turnstile 时，开着的下场是「注册和登录都点不动」。
--    已存在的库不受影响（on conflict do nothing）：线上实例库里是显式 true。
insert into app_settings (key, value, note)
values ('signup_captcha_required', 'false'::jsonb, '前端是否显示并要求 Cloudflare Turnstile；必须与 Supabase security_captcha_enabled 一致')
on conflict (key) do nothing;


-- 2. 公开配置多返回一个字段
create or replace function arena_signup_config() returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'invite_required',   app_setting_bool('signup_invite_required', true),
    'upload_lock_hours', app_setting_num('new_account_upload_lock_hours', 24)::int,
    'captcha_required',  app_setting_bool('signup_captcha_required', true)
  )
$$;


-- 3. 改配置的白名单加上这个键
create or replace function arena_set_setting(p_key text, p_value jsonb) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not (app_is_service() or session_user in ('postgres', 'supabase_admin')) then
    raise exception '改配置需要 service_role' using errcode = 'insufficient_privilege';
  end if;

  if p_key not in (
    'signup_invite_required',
    'new_account_upload_lock_hours',
    'signup_captcha_required'
  ) then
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


-- 回滚：
--   drop function if exists arena_signup_config();  -- 然后重跑 0007
--   delete from app_settings where key = 'signup_captcha_required';
