-- 0013_onboarding.sql
-- ---------------------------------------------------------------------------
-- 新用户首程：默认知识库 + 引导完成标记
--
-- 为什么在「邮箱确认」时才建库，而不是注册时：
--   注册后不确认邮箱的人登不进来，给他建库只会留下 7 天垃圾（0009 才清）。
--   确认那一刻建库，用户第一次登录就看到一个能直接用的库。
--
-- 为什么要前端 RPC 兜底：
--   触发器只在 email_confirmed_at 从 null 变成非 null 时触发；存量账号
--   （已确认但当时还没这个功能）不会被补。登录后前端调一次幂等 RPC，
--   覆盖这些人和任何漏掉的边缘情况。
--
-- 默认库形态：name=「我的技巧」、emoji=🏆、id=kb_+8 位随机、sort_order=10。
-- id 是全局主键（text），所以不能像名字那样按工作区唯一，必须随机。
-- ---------------------------------------------------------------------------

-- 1. 引导完成标记：null = 还没看过引导
alter table workspaces add column if not exists onboarding_done_at timestamptz;

comment on column workspaces.onboarding_done_at is '用户点过「知道了，开始用」的时间；null 表示首次进站要展示引导';


-- ---------------------------------------------------------------------------
-- 2. 建默认库（幂等，可被触发器和 RPC 共用）
-- ---------------------------------------------------------------------------
-- 只有「当前工作区一个库都没有」时才建；用户自己已经建过库就绝不动。
create or replace function app_ensure_default_domain(p_user uuid) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ws      uuid;
  v_done    timestamptz;
  v_id      text;
  v_name    text;
  v_created boolean := false;
begin
  -- 取他参与的工作区，自己拥有的优先
  select w.id, w.onboarding_done_at
    into v_ws, v_done
    from workspaces w
    join workspace_members m on m.workspace_id = w.id
   where m.user_id = p_user
   order by (w.owner_id = p_user) desc, w.created_at
   limit 1;

  if v_ws is null then
    return jsonb_build_object('domain_id', null, 'domain_name', null,
                              'created', false, 'needs_onboarding', false);
  end if;

  select d.id, d.name into v_id, v_name
    from domains d
   where d.workspace_id = v_ws
   order by d.sort_order, d.created_at
   limit 1;

  if v_id is null then
    -- 极小概率撞 id：重试几次（全局主键，多工作区都用 kb_ 前缀）
    for _attempt in 1..5 loop
      v_id := 'kb_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
      begin
        insert into domains (id, name, emoji, workspace_id, sort_order, description)
        values (v_id, '我的技巧', '🏆', v_ws, 10,
                '默认知识库：先在这里记技巧，随时能改名，也能再建别的库');
        v_created := true;
        v_name := '我的技巧';
        exit;
      exception when unique_violation then
        v_id := null;
      end;
    end loop;
  end if;

  return jsonb_build_object(
    'domain_id',        v_id,
    'domain_name',      v_name,
    'created',          v_created,
    'needs_onboarding', v_done is null
  );
end $$;

revoke all on function app_ensure_default_domain(uuid) from public;


-- ---------------------------------------------------------------------------
-- 3. 前端可调的两个 RPC（只作用于自己）
-- ---------------------------------------------------------------------------
create or replace function arena_ensure_default_domain() returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception '需要登录' using errcode = 'insufficient_privilege';
  end if;
  return app_ensure_default_domain(v_uid);
end $$;

revoke all on function arena_ensure_default_domain() from public;
grant execute on function arena_ensure_default_domain() to authenticated;


create or replace function arena_finish_onboarding() returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_n   int;
begin
  if v_uid is null then
    raise exception '需要登录' using errcode = 'insufficient_privilege';
  end if;

  update workspaces w
     set onboarding_done_at = now()
   where w.onboarding_done_at is null
     and exists (select 1 from workspace_members m
                  where m.workspace_id = w.id and m.user_id = v_uid);
  get diagnostics v_n = row_count;
  return v_n > 0;
end $$;

revoke all on function arena_finish_onboarding() from public;
grant execute on function arena_finish_onboarding() to authenticated;


-- ---------------------------------------------------------------------------
-- 4. 邮箱确认那一刻建库
-- ---------------------------------------------------------------------------
-- 注意：只挂 email_confirmed_at 的 UPDATE；注册 INSERT（autoconfirm 打开时
-- 直接就是非 null）由前端 RPC 兜底，不在这里重复处理。
create or replace function app_seed_domain_on_confirm() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform app_ensure_default_domain(new.id);
  return new;
end $$;

drop trigger if exists app_seed_domain_on_confirm on auth.users;
create trigger app_seed_domain_on_confirm
  after update of email_confirmed_at on auth.users
  for each row
  when (old.email_confirmed_at is null and new.email_confirmed_at is not null)
  execute function app_seed_domain_on_confirm();


-- 回滚：
--   drop trigger if exists app_seed_domain_on_confirm on auth.users;
--   drop function if exists app_seed_domain_on_confirm();
--   drop function if exists app_ensure_default_domain(uuid);
--   drop function if exists arena_ensure_default_domain();
--   drop function if exists arena_finish_onboarding();
--   alter table workspaces drop column if exists onboarding_done_at;
