-- ============================================================================
-- 0018_price_adjust.sql · 调价：Pro 年卡 ¥88 / 月付 ¥9.9
-- ============================================================================
-- 目标：只改订单金额门槛，发放天数不变：
--   年卡商品：88 × 数量（原 168）→ 365 天 × 数量
--   月付商品：9.9 × 数量（原 19）→ 30 天 × 数量
--   兜底（无标题可识别时）：≥ 88 → 365 天；≥ 9.9 → 30 天
--   订阅方案：9.9 × 月数（原 19）
--
-- 兼容：校验仍是「≥ 门槛」，调价前已付款的旧价订单（168 / 19）照常可兑换；
--       差额或自选金额单仍被拒（自选金额在函数开头直接拒绝）。
-- 依赖：0017_billing_afdian.sql（afdian_orders / pro_until / 两个发放函数保持不变）。
-- 幂等：create or replace，可重复执行。
-- 回滚：重跑 0017_billing_afdian.sql 第 4 节（app_afdian_order_days）即可恢复旧门槛。
-- ============================================================================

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
      if v_amount < 88 * v_count then
        raise exception '订单金额与年卡价格不符，不能兑换' using errcode = 'check_violation';
      end if;
      return 365 * v_count;
    elsif v_title like '%月%' then
      if v_amount < 9.9 * v_count then
        raise exception '订单金额与月付价格不符，不能兑换' using errcode = 'check_violation';
      end if;
      return 30 * v_count;
    elsif v_amount >= 88 then
      return 365;
    elsif v_amount >= 9.9 then
      return 30;
    end if;
    raise exception '未识别的商品，不能兑换 Pro' using errcode = 'check_violation';
  end if;

  -- 订阅方案：按赞助月份 × 30 天
  if v_amount < 9.9 * v_month then
    raise exception '订单金额不足，不能兑换 Pro 月付' using errcode = 'check_violation';
  end if;
  return 30 * v_month;
end $$;

revoke all on function app_afdian_order_days(jsonb) from public;

notify pgrst, 'reload schema';
