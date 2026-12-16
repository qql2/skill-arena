-- 0011_email_events.sql
-- 记 Resend 的投递事件（退信 / 投诉 / 延迟 / 送达）
-- ---------------------------------------------------------------------------
-- 为什么需要：发信走 Resend 之后，用户填错邮箱 → 信退回来，但库里看不出任何异常，
-- 账号照样存在、还占一个工作区。有了这张表，至少能查「哪些地址根本收不到信」。
--
-- 写入方是 Cloudflare Worker（deploy/mail-hook/），用 service_role 走 PostgREST。
-- 表本身不给 anon / authenticated 任何权限，RLS 打开（默认拒绝），只有 service_role 能读写。
--
-- 回滚：drop table if exists app_email_events;

create table if not exists app_email_events (
  id          bigserial primary key,
  resend_id   text,                       -- 邮件服务商返回的邮件 id
  event       text not null,              -- email.bounced / email.complained / email.delivery_delayed / email.delivered
  email       text,                       -- 收件人
  bounce_type text,                       -- Permanent（永久退信）/ Transient（临时）
  reason      text,                       -- 退信原因原文
  subject     text,
  payload     jsonb not null,             -- 原始事件，方便以后补字段
  created_at  timestamptz not null default now()
);

create index if not exists app_email_events_email_idx on app_email_events (email);
create index if not exists app_email_events_created_idx on app_email_events (created_at desc);
create index if not exists app_email_events_event_idx on app_email_events (event);

alter table app_email_events enable row level security;

revoke all on app_email_events from anon, authenticated;
grant all on app_email_events to service_role;
grant usage, select on sequence app_email_events_id_seq to service_role;

comment on table app_email_events is 'Resend 投递事件（由 Cloudflare Worker 写入；只 service_role 可访问）';
