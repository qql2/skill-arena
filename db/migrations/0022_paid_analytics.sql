-- ============================================================================
-- 0022_paid_analytics.sql · 付费成功事件 paid 的库侧准备（2026-12-27）
-- ============================================================================
-- 背景：付费转化（paid）不能由前端上报，只在「支付确认成功」的唯一可信点由
--       Cloudflare Pages Functions 用 service_role 写入 analytics_events：
--         · 爱发电：/api/afdian/webhook 回查 status=2 且留言邮箱首次自动开通
--                   或 /api/afdian/claim 回查 status=2 且本次首次绑定到当前账号
--         · 支付宝即刻收：/api/vibepay/status 的 purchase.consult 返回 ALLOW 且权益有变化
-- 库侧配合两处：
--   1. vibepay_purchases 增加归因列（visitor_id / utm_*）与 paid_recorded_at 去重列：
--      下单时把浏览器 sa_vid / sa_utm 写进台账；核单成功时回填到 paid 事件；
--      paid_recorded_at 用原子 PATCH（is.null → now）占用，轮询/并发多次也只记一条 paid。
--   2. analytics_events 的 anon / authenticated INSERT 策略收紧为「不能写 event='paid'」：
--      paid 只允许 service_role（Pages Functions）写入，避免前端伪造付费成功。
-- 幂等：add column if not exists / drop policy if exists / create policy；可重复执行。
-- 回滚：
--   alter table vibepay_purchases drop column if exists visitor_id, drop column if exists utm_source,
--     drop column if exists utm_medium, drop column if exists utm_campaign,
--     drop column if exists utm_content, drop column if exists utm_term,
--     drop column if exists paid_recorded_at;
--   drop policy if exists analytics_events_insert on analytics_events;
--   create policy analytics_events_insert on analytics_events
--     for insert to anon, authenticated
--     with check (user_id is not distinct from auth.uid());
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. 支付宝购买台账：来源归因 + 付费埋点去重
-- ---------------------------------------------------------------------------
alter table vibepay_purchases add column if not exists visitor_id text;
alter table vibepay_purchases add column if not exists utm_source text;
alter table vibepay_purchases add column if not exists utm_medium text;
alter table vibepay_purchases add column if not exists utm_campaign text;
alter table vibepay_purchases add column if not exists utm_content text;
alter table vibepay_purchases add column if not exists utm_term text;
alter table vibepay_purchases add column if not exists paid_recorded_at timestamptz;

comment on column vibepay_purchases.visitor_id is
  '下单时浏览器 localStorage sa_vid（合法才存）；核单成功后写入 analytics_events(paid) 的 visitor_id';
comment on column vibepay_purchases.paid_recorded_at is
  '付费成功埋点已写入的时间；null = 尚未写入（原子占用，保证轮询只记一次 paid）';

-- ---------------------------------------------------------------------------
-- 2. analytics_events：前端（anon / authenticated）不得写 paid
-- ---------------------------------------------------------------------------
drop policy if exists analytics_events_insert on analytics_events;
create policy analytics_events_insert on analytics_events
  for insert to anon, authenticated
  with check (user_id is not distinct from auth.uid() and event <> 'paid');

comment on column analytics_events.event is
  'page_view | signup | login | domain_create | technique_create | battle_create（前端 track）；paid（仅服务端核单成功以 service_role 写入）';
comment on column analytics_events.visitor_id is
  '浏览器本地随机 id（localStorage sa_vid），不关联任何个人身份；paid 拿不到时用 srv_<md5(订单号)> 占位';
comment on column analytics_events.meta is
  '事件附带的小 JSON（如 signup 是否需确认邮箱；paid 记 channel / order_id / plan / days_added 等）';

notify pgrst, 'reload schema';
