-- ============================================================================
-- 0020_vibepay.sql · 支付宝「即刻收」直连（Vibe Pay）：购买入口台账 + 权益同步
-- ============================================================================
-- 目标：把站内二维码购买 Pro 时长包（ONE_TIME_DURATION）的本地侧补齐：
--   1. vibepay_purchases —— purchase.create 的 out_request_no 台账（只 service_role）
--   2. arena_vibepay_sync —— 把 purchase.consult 返回的 valid_until 同步到
--      workspaces.pro_until（只延长不缩短；长期 Pro 不变）
--
-- 说明：商品/订单/权益的权威数据在支付宝「即刻收」侧；本地只做权益镜像与
--       请求号留档。没有异步通知，权益以服务端重新 consult 且 decision=ALLOW 为准。
-- 安全：两张对象只给 service_role；函数内再校验 role。
-- 幂等：create table if not exists / create or replace，可重复执行。
-- 回滚：
--   drop function if exists arena_vibepay_sync(uuid, timestamptz, timestamptz);
--   drop table if exists vibepay_purchases;
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. 购买入口请求台账
-- ---------------------------------------------------------------------------
create table if not exists vibepay_purchases (
  out_request_no   text primary key,
  user_id          uuid not null,
  workspace_id     uuid references workspaces(id) on delete set null,
  sku_id           text,
  duration_period  text,
  display_name     text,
  price            numeric(12,2),
  purchase_url     text,
  purchase_qr_code text,
  expire_time      timestamptz,
  created_at       timestamptz not null default now()
);

create index if not exists vibepay_purchases_user_idx
  on vibepay_purchases (user_id, created_at desc);

alter table vibepay_purchases enable row level security;  -- 无策略：只有 definer 函数 / service_role 能碰
revoke all on vibepay_purchases from anon, authenticated;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on vibepay_purchases to service_role;
  end if;
end $$;

comment on table vibepay_purchases is
  '支付宝即刻收 purchase.create 请求台账：out_request_no 唯一；商品/订单/权益权威在支付宝侧';

-- ---------------------------------------------------------------------------
-- 2. 权益同步：支付宝 valid_until → workspaces.pro_until
-- ---------------------------------------------------------------------------
-- 规则：
--   - 只允许 service_role / 库主调用
--   - 用户工作区取 workspace_members.role='owner' 的最早一个（与 arena_my_plan 一致）
--   - 已有长期 Pro（plan='pro' 且 pro_until is null）保持不变
--   - 已有更晚的到期时间（例如爱发电买的）保留更晚者，只延长不缩短
--   - 幂等：同一 valid_until 重复同步不改变结果
create or replace function arena_vibepay_sync(
  p_user_id uuid,
  p_valid_until timestamptz,
  p_valid_from timestamptz default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ws    uuid;
  v_plan  text;
  v_until timestamptz;
  v_new   timestamptz;
begin
  if not (app_is_service() or session_user in ('postgres', 'supabase_admin')) then
    raise exception '只有 service_role 可以同步权益' using errcode = 'insufficient_privilege';
  end if;
  if p_user_id is null or p_valid_until is null then
    raise exception '参数不完整：缺少用户或到期时间' using errcode = 'check_violation';
  end if;

  select m.workspace_id into v_ws
    from workspace_members m
   where m.user_id = p_user_id and m.role = 'owner'
   order by m.created_at, m.workspace_id
   limit 1;
  if v_ws is null then
    raise exception '找不到该账号名下的工作区' using errcode = 'check_violation';
  end if;

  select w.plan, w.pro_until into v_plan, v_until
    from workspaces w where w.id = v_ws for update;

  -- 人工长期 Pro：不动
  if v_plan = 'pro' and v_until is null then
    return jsonb_build_object(
      'ok', true, 'workspace_id', v_ws, 'plan', 'pro', 'pro_until', null,
      'vibepay_valid_until', p_valid_until, 'unchanged', true, 'reason', 'long_term'
    );
  end if;

  v_new := greatest(coalesce(v_until, p_valid_until), p_valid_until);

  update workspaces
     set plan = 'pro', pro_until = v_new
   where id = v_ws;

  return jsonb_build_object(
    'ok', true, 'workspace_id', v_ws, 'plan', 'pro', 'pro_until', v_new,
    'vibepay_valid_until', p_valid_until,
    'vibepay_valid_from', p_valid_from,
    'unchanged', v_new is not distinct from v_until,
    'kept_longer', v_new > p_valid_until
  );
end $$;

revoke all on function arena_vibepay_sync(uuid, timestamptz, timestamptz) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function arena_vibepay_sync(uuid, timestamptz, timestamptz) to service_role;
  end if;
end $$;

notify pgrst, 'reload schema';
