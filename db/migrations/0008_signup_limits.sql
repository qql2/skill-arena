-- ===========================================================================
-- 0008_signup_limits.sql · 同域名注册上限改成可调（开放注册后 3 个/天太紧）
-- ===========================================================================
-- 背景：0006 里写死「免费邮箱域名 24h 最多 3 个」。那是邀请制时期的保守值，
--       开放注册后大部分用户用 qq/163 邮箱，3 个/天等于把付费用户挡在门外。
-- 现在：两个上限搬进 app_settings，默认 50（免费邮箱域名）/ 200（其他域名）。
--       人机验证（Turnstile）已经挡掉脚本，域名限流只需要挡「同一天刷几十个」。
--
-- 幂等：insert ... on conflict do nothing / create or replace
-- 回滚：delete from app_settings where key in ('signup_free_domain_daily_limit','signup_other_domain_daily_limit');
--       然后重跑 0007（会恢复成 3 / 20 的硬编码）
-- ===========================================================================

insert into app_settings (key, value, note) values
  ('signup_free_domain_daily_limit',  '50'::jsonb,
   'qq/163/gmail 这类公共邮箱域名，24 小时内最多注册几个'),
  ('signup_other_domain_daily_limit', '200'::jsonb,
   '企业/自建域名，24 小时内最多注册几个')
on conflict (key) do nothing;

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

  -- 1. 一次性邮箱
  if exists (select 1 from blocked_email_domains b where b.domain = v_domain) then
    raise exception '这个邮箱域名不支持注册，请用常用邮箱' using errcode = 'check_violation';
  end if;

  -- 2. 同域名洪水（限额可调，见 app_settings）
  if v_domain in ('qq.com','foxmail.com','163.com','126.com','yeah.net','sina.com',
                  'sohu.com','139.com','aliyun.com','gmail.com','outlook.com','hotmail.com','live.com') then
    v_limit := app_setting_num('signup_free_domain_daily_limit', 50)::int;
  else
    v_limit := app_setting_num('signup_other_domain_daily_limit', 200)::int;
  end if;

  select count(*) into v_recent
    from signup_events e
   where e.email_domain = v_domain
     and e.created_at > now() - interval '24 hours';

  if v_recent >= v_limit then
    raise exception '这个邮箱域名今天注册次数已满，请明天再试或换一个邮箱' using errcode = 'check_violation';
  end if;

  -- 3. 邀请码（只在开关打开时校验）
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


-- 允许 arena_set_setting 改这两个新键
create or replace function arena_set_setting(p_key text, p_value jsonb) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not (app_is_service() or session_user in ('postgres', 'supabase_admin')) then
    raise exception '改配置需要 service_role' using errcode = 'insufficient_privilege';
  end if;

  if p_key not in ('signup_invite_required',
                   'new_account_upload_lock_hours',
                   'signup_free_domain_daily_limit',
                   'signup_other_domain_daily_limit') then
    raise exception '未知配置项：%', p_key using errcode = 'check_violation';
  end if;

  update app_settings set value = p_value, updated_at = now() where key = p_key;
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

notify pgrst, 'reload schema';

select
  app_setting_num('signup_free_domain_daily_limit', 50)  as free_domain_limit,
  app_setting_num('signup_other_domain_daily_limit', 200) as other_domain_limit,
  app_setting_bool('signup_invite_required', true)        as invite_required;
