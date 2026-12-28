-- ============================================================================
-- 0017_billing_afdian.sql · 套餐到期时间 + 爱发电订单/领取
-- ============================================================================
-- 目标：把「收费闭环」的数据库侧补齐：
--   1. workspaces.pro_until —— Pro 到期时间（null 且 plan=pro = 人工长期 Pro）
--   2. 有效套餐判定 app_workspace_limit 改按到期时间算，过期自动回落 free
--   3. afdian_orders —— 订单台账（只 service_role 可读写）
--   4. arena_my_plan() —— 前端套餐与用量
--   5. arena_afdian_ingest_order / arena_afdian_claim_order —— 核单后发 Pro
--
-- 安全：订单只有 service_role 能碰；两个发权益函数内部校验 role；
--       订单金额必须对得上（月付 19×月数 / 年卡 168×数量），自选金额单不给 Pro。
-- 幂等：可重复执行；同一订单重复领取不重复加时长。
-- 回滚：见文件末尾注释。
-- ============================================================================

alter table workspaces add column if not exists pro_until timestamptz;
comment on column workspaces.pro_until is
  'Pro 到期时间；plan=pro 且 pro_until 过期时按 free 计算额度（无需定时任务）；pro_until 为 null 表示人工长期 Pro';

-- ---------------------------------------------------------------------------
-- 1. 订单台账
-- ---------------------------------------------------------------------------
create table if not exists afdian_orders (
  out_trade_no         text primary key,
  afdian_user_id       text,
  title                text,
  plan_id              text,
  month                integer,
  total_amount         numeric(12,2),
  status               integer,
  remark               text,
  product_type         integer,
  sku_detail           jsonb not null default '[]'::jsonb,
  raw                  jsonb not null default '{}'::jsonb,
  days_granted         integer not null default 0,
  claimed_user_id      uuid,
  claimed_workspace_id uuid references workspaces(id) on delete set null,
  claimed_at           timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create index if not exists afdian_orders_claimed_user_idx on afdian_orders (claimed_user_id);
create index if not exists afdian_orders_created_idx on afdian_orders (created_at desc);

alter table afdian_orders enable row level security;   -- 无策略：只有 definer 函数（service_role）能碰
revoke all on afdian_orders from anon, authenticated;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on afdian_orders to service_role;
  end if;
end $$;

comment on table afdian_orders is
  '爱发电订单台账：out_trade_no 唯一；claimed_workspace_id 非空即已发过 Pro，只读回查用';

-- ---------------------------------------------------------------------------
-- 2. 有效套餐：过期自动回落 free
-- ---------------------------------------------------------------------------
-- 旧实现只看 w.plan；现在多一层「pro 是否过期」。pro_until 为 null 的 pro 视为长期。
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
    join app_plan_limits l
      on l.plan = case
                    when w.plan = 'pro' and (w.pro_until is null or w.pro_until > now()) then 'pro'
                    else 'free'
                  end
   where w.id = p_ws
$$;

-- ---------------------------------------------------------------------------
-- 3. 前端套餐与用量（arena_my_plan）
-- ---------------------------------------------------------------------------
create or replace function arena_my_plan() returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid       uuid := auth.uid();
  v_ws        uuid;
  v_plan_raw  text;
  v_until     timestamptz;
  v_effective text;
  v_lim       record;
  v_domains   integer := 0;
  v_techs     integer := 0;
  v_images    integer := 0;
begin
  if v_uid is null then
    return jsonb_build_object('signed_in', false);
  end if;

  select m.workspace_id into v_ws
    from workspace_members m
   where m.user_id = v_uid
   order by m.created_at, m.workspace_id
   limit 1;

  if v_ws is null then
    return jsonb_build_object('signed_in', true, 'plan', null);
  end if;

  select w.plan, w.pro_until into v_plan_raw, v_until
    from workspaces w where w.id = v_ws;

  v_effective := case
                   when v_plan_raw = 'pro' and (v_until is null or v_until > now()) then 'pro'
                   else 'free'
                 end;

  select l.max_domains, l.max_techniques, l.max_images into v_lim
    from app_plan_limits l where l.plan = v_effective;

  select count(*) into v_domains from domains d where d.workspace_id = v_ws;

  select count(*) into v_techs
    from techniques t join domains d on d.id = t.domain_id
   where d.workspace_id = v_ws;

  select count(*) into v_images
    from storage.objects o
   where o.bucket_id = 'skill-arena'
     and o.name like 'techniques/%'
     and app_object_domain(o.name) in (select d.id from domains d where d.workspace_id = v_ws);

  return jsonb_build_object(
    'signed_in',  true,
    'workspace_id', v_ws,
    'plan',       v_effective,
    'pro_until',  case when v_effective = 'pro' then v_until else null end,
    'limits',     jsonb_build_object(
                    'domains',    coalesce(v_lim.max_domains, 0),
                    'techniques', coalesce(v_lim.max_techniques, 0),
                    'images',     coalesce(v_lim.max_images, 0)
                  ),
    'usage',      jsonb_build_object(
                    'domains',    v_domains,
                    'techniques', v_techs,
                    'images',     v_images
                  )
  );
end $$;

revoke all on function arena_my_plan() from public;
grant execute on function arena_my_plan() to authenticated;

-- ---------------------------------------------------------------------------
-- 4. 订单 → 天数 / 校验金额
-- ---------------------------------------------------------------------------
create or replace function app_afdian_order_days(p_order jsonb) returns integer
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_no     text := btrim(coalesce(p_order->>'out_trade_no', ''));
  v_type   integer := coalesce((p_order->>'product_type')::integer, 0);
  v_month  integer := greatest(coalesce((p_order->>'month')::integer, 1), 1);
  v_count  integer := greatest(coalesce((p_order->'sku_detail'->0->>'count')::integer, 1), 1);
  v_amount numeric := coalesce((p_order->>'total_amount')::numeric, 0);
  v_title  text := coalesce(p_order->>'title', '')
                   || ' ' || coalesce(p_order->'sku_detail'->0->>'name', '');
begin
  if v_no = '' then
    raise exception '订单缺少订单号' using errcode = 'check_violation';
  end if;

  -- 自选金额 / 固定赞助：不是 Pro 商品，不能兑换
  if v_title like '%自选%' then
    raise exception '自选金额订单不是 Pro 商品，不能兑换' using errcode = 'check_violation';
  end if;

  if v_type = 1 then
    -- 商品：年卡 / 月卡（按 sku 名称或标题识别；金额兜底校验）
    if v_title like '%年卡%' or v_title like '%年%' then
      if v_amount < 168 * v_count then
        raise exception '订单金额与年卡价格不符，不能兑换' using errcode = 'check_violation';
      end if;
      return 365 * v_count;
    elsif v_title like '%月%' then
      if v_amount < 19 * v_count then
        raise exception '订单金额与月付价格不符，不能兑换' using errcode = 'check_violation';
      end if;
      return 30 * v_count;
    elsif v_amount >= 168 then
      return 365;
    elsif v_amount >= 19 then
      return 30;
    end if;
    raise exception '未识别的商品，不能兑换 Pro' using errcode = 'check_violation';
  end if;

  -- 订阅方案：按赞助月份 × 30 天
  if v_amount < 19 * v_month then
    raise exception '订单金额不足，不能兑换 Pro 月付' using errcode = 'check_violation';
  end if;
  return 30 * v_month;
end $$;

revoke all on function app_afdian_order_days(jsonb) from public;

-- ---------------------------------------------------------------------------
-- 5. 内部：核验后的订单落库并绑定到指定用户（只被下面两函数调用）
-- ---------------------------------------------------------------------------
create or replace function app_afdian_apply(p_order jsonb, p_user_id uuid) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_no       text := btrim(coalesce(p_order->>'out_trade_no', ''));
  v_status   integer := coalesce((p_order->>'status')::integer, 0);
  v_days     integer;
  v_ws       uuid;
  v_claimed  uuid;
  v_claimed_by uuid;
  v_until    timestamptz;
begin
  if p_user_id is null then
    raise exception '缺少用户' using errcode = 'check_violation';
  end if;
  if v_status <> 2 then
    raise exception '订单尚未支付成功' using errcode = 'check_violation';
  end if;

  v_days := app_afdian_order_days(p_order);

  select m.workspace_id into v_ws
    from workspace_members m
   where m.user_id = p_user_id and m.role = 'owner'
   order by m.created_at, m.workspace_id
   limit 1;
  if v_ws is null then
    raise exception '找不到该账号名下的工作区' using errcode = 'check_violation';
  end if;

  -- 先保证订单行存在（幂等），再锁行判断归属
  insert into afdian_orders (
    out_trade_no, afdian_user_id, title, plan_id, month, total_amount, status,
    remark, product_type, sku_detail, raw
  ) values (
    v_no,
    p_order->>'user_id',
    p_order->>'title',
    p_order->>'plan_id',
    nullif(p_order->>'month', '')::integer,
    nullif(p_order->>'total_amount', '')::numeric(12,2),
    v_status,
    p_order->>'remark',
    nullif(p_order->>'product_type', '')::integer,
    coalesce(p_order->'sku_detail', '[]'::jsonb),
    p_order
  )
  on conflict (out_trade_no) do nothing;

  select claimed_workspace_id, claimed_user_id into v_claimed, v_claimed_by
    from afdian_orders where out_trade_no = v_no for update;

  if v_claimed is not null then
    if v_claimed_by = p_user_id then
      select w.pro_until into v_until from workspaces w where w.id = v_ws;
      return jsonb_build_object(
        'ok', true, 'already_claimed', true, 'order_no', v_no,
        'plan', 'pro', 'pro_until', v_until, 'days_added', 0
      );
    end if;
    raise exception '该订单已被其他账号使用' using errcode = 'check_violation';
  end if;

  update afdian_orders
     set afdian_user_id = p_order->>'user_id',
         title = p_order->>'title',
         plan_id = p_order->>'plan_id',
         month = nullif(p_order->>'month', '')::integer,
         total_amount = nullif(p_order->>'total_amount', '')::numeric(12,2),
         status = v_status,
         remark = p_order->>'remark',
         product_type = nullif(p_order->>'product_type', '')::integer,
         sku_detail = coalesce(p_order->'sku_detail', '[]'::jsonb),
         raw = p_order,
         days_granted = v_days,
         claimed_user_id = p_user_id,
         claimed_workspace_id = v_ws,
         claimed_at = now(),
         updated_at = now()
   where out_trade_no = v_no;

  update workspaces
     set plan = 'pro',
         pro_until = greatest(coalesce(pro_until, now()), now()) + make_interval(days => v_days)
   where id = v_ws
   returning pro_until into v_until;

  return jsonb_build_object(
    'ok', true, 'already_claimed', false, 'order_no', v_no,
    'plan', 'pro', 'pro_until', v_until, 'days_added', v_days
  );
end $$;

revoke all on function app_afdian_apply(jsonb, uuid) from public;

-- ---------------------------------------------------------------------------
-- 6. Webhook 入口：记录订单，若留言里有匹配邮箱则自动开通
-- ---------------------------------------------------------------------------
create or replace function arena_afdian_ingest_order(p_order jsonb) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_no    text := btrim(coalesce(p_order->>'out_trade_no', ''));
  v_email text;
  v_uid   uuid;
  v_claimed uuid;
begin
  if not (app_is_service() or session_user in ('postgres', 'supabase_admin')) then
    raise exception '只有 service_role 可以记录订单' using errcode = 'insufficient_privilege';
  end if;
  if coalesce((p_order->>'status')::integer, 0) <> 2 then
    return jsonb_build_object('ok', true, 'stored', false, 'reason', 'not_paid');
  end if;

  perform app_afdian_order_days(p_order); -- 校验商品/金额

  insert into afdian_orders (
    out_trade_no, afdian_user_id, title, plan_id, month, total_amount, status,
    remark, product_type, sku_detail, raw
  ) values (
    v_no, p_order->>'user_id', p_order->>'title', p_order->>'plan_id',
    nullif(p_order->>'month', '')::integer,
    nullif(p_order->>'total_amount', '')::numeric(12,2),
    2, p_order->>'remark', nullif(p_order->>'product_type', '')::integer,
    coalesce(p_order->'sku_detail', '[]'::jsonb), p_order
  )
  on conflict (out_trade_no) do update
    set updated_at = now()
    where afdian_orders.claimed_workspace_id is null;

  select claimed_workspace_id into v_claimed
    from afdian_orders where out_trade_no = v_no;

  if v_claimed is not null then
    return jsonb_build_object('ok', true, 'stored', true, 'claimed', true);
  end if;

  -- 付款留言/备注里的注册邮箱：匹配到账号则自动开通
  v_email := (regexp_match(coalesce(p_order->>'remark', ''),
              '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'))[1];
  if v_email is not null then
    select u.id into v_uid from auth.users u where lower(u.email) = lower(v_email) limit 1;
    if v_uid is not null then
      begin
        return app_afdian_apply(p_order, v_uid);
      exception when others then
        return jsonb_build_object('ok', true, 'stored', true, 'claimed', false,
                                  'auto_claim_error', sqlerrm);
      end;
    end if;
  end if;

  return jsonb_build_object('ok', true, 'stored', true, 'claimed', false);
end $$;

revoke all on function arena_afdian_ingest_order(jsonb) from public;

-- ---------------------------------------------------------------------------
-- 7. 站内兑换入口：已登录用户提交订单号（Functions 校验 JWT 后以 service_role 调用）
-- ---------------------------------------------------------------------------
create or replace function arena_afdian_claim_order(p_order jsonb, p_user_id uuid) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not (app_is_service() or session_user in ('postgres', 'supabase_admin')) then
    raise exception '只有 service_role 可以发放 Pro' using errcode = 'insufficient_privilege';
  end if;
  return app_afdian_apply(p_order, p_user_id);
end $$;

revoke all on function arena_afdian_claim_order(jsonb, uuid) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function arena_afdian_ingest_order(jsonb) to service_role;
    grant execute on function arena_afdian_claim_order(jsonb, uuid) to service_role;
  end if;
end $$;

notify pgrst, 'reload schema';

-- 回滚：
--   drop function if exists arena_afdian_claim_order(jsonb, uuid);
--   drop function if exists arena_afdian_ingest_order(jsonb);
--   drop function if exists app_afdian_apply(jsonb, uuid);
--   drop function if exists app_afdian_order_days(jsonb);
--   drop function if exists arena_my_plan();
--   drop table if exists afdian_orders;
--   重跑 0006 的 app_workspace_limit 段；alter table workspaces drop column pro_until;
