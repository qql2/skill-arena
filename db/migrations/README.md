# 数据库迁移

`db/schema.sql` 是**基线**（新库从零建全模型），`db/migrations/` 是**增量**（已存在的库往前推）。
两者的分界线：`schema.sql` 只管「表/列/触发器/视图长什么样」，迁移只管「怎么从旧样子变成新样子」。

## 新库怎么建（从零）

```bash
psql "$DATABASE_URL" -f db/schema.sql          # 基线：表、触发器、视图
for f in db/migrations/000*.sql; do            # 增量：工作区 + 租户 RLS
  psql "$DATABASE_URL" -f "$f"
done
```

Supabase 上没法直接 psql 时，用 Management API（`POST /v1/projects/<ref>/database/query`）
把文件内容当 `{"query": "<sql>"}` 发过去，效果一样。

## 已有库怎么升

按文件名数字顺序跑 `db/migrations/*.sql`，**每个文件都是幂等的**（`if not exists` / `create or replace` /
先 drop 后建），重复执行不会坏。

| 文件 | 内容 | 回滚方式 |
|---|---|---|
| `0001_workspaces.sql` | 工作区表、`domains.workspace_id`、注册自动开区、存量回填 | `drop column domains.workspace_id` + `drop table workspaces cascade` |
| `0002_domain_id_redundancy.sql` | 三张裸表补 `domain_id` + 维护触发器 | `drop column domain_id`（三张表各一句） |
| `0003_tenant_rls.sql` | 按工作区判定的 RLS、收紧 definer 函数 | 重跑 `db/security-supabase-auth.sql` |
| `0004_storage_isolation.sql` | 图片写策略按路径判归属；读保持公开 | 重跑 `db/migrate-2026-11-30-image-upload-auth.sql` |
| `0005_legacy_viewer.sql` | 老邮箱白名单访客 → `workspace_members.role='viewer'`；清 `*_viewer_select` 残留 | 删 viewer 成员 + 域 `workspace_id` 置 null + 重跑 `db/security-viewer.sql` |
| `0006_abuse_guard.sql` | 注册闸门（邀请码 + 一次性邮箱 + 域名洪水）、套餐额度触发器 | drop 触发器 + drop 5 张表 |
| `0007_signup_open.sql` | 闸门改运行时开关（`app_settings`）+ 新号 24h 禁传图 + 两个前端预检 RPC | 删 `app_settings` 两行配置 + 重跑 0006 |
| `0008_signup_limits.sql` | 同域名注册上限搬进配置（公共邮箱域名 50/天、其他 200/天） | 删两个配置键 + 重跑 0007 |
| `0009_unconfirmed_cleanup.sql` | `app_purge_unconfirmed_users()` + pg_cron 每天清 7 天未确认的僵尸账号及其空工作区 | `cron.unschedule('arena-purge-unconfirmed')` + drop 函数 |
| `0010_user_delete_reap.sql` | `auth.users` AFTER DELETE 触发器：后台删用户时回收独占的空工作区 | `drop trigger app_reap_workspace on auth.users` + drop 函数 |
| `0011_email_events.sql` | Resend 投递事件表 `app_email_events`（退信/投诉/延迟，只 service_role 可读写） | `drop table app_email_events` |
| `0012_captcha_flag.sql` | `app_settings.signup_captcha_required` + `arena_signup_config()` 返回 `captcha_required`：前端据此决定是否显示 Turnstile（避免与服务端 `security_captcha_enabled` 不同步导致死锁） | 重跑 0007 的 `arena_signup_config` + `delete from app_settings where key='signup_captcha_required'` |
| `0013_onboarding.sql` | 新用户首程：`workspaces.onboarding_done_at` + 邮箱确认触发器建默认库「我的技巧」+ `arena_ensure_default_domain()` / `arena_finish_onboarding()` | 见文件末尾 drop 清单 + `alter table workspaces drop column onboarding_done_at` |
| `0014_backfill_onboarding.sql` | 存量工作区（已有库）标记成「已看过引导」，不让老用户被弹新手引导 | 无需回滚（数据回填） |
| `0015_reap_empty_default.sql` | 修 0010 回收失效：0013 自动建的默认库让「库全空」条件不成立，改为「所有库都没有技巧/对战/标签/复习卡」才回收 | 重跑 `0010` 的 `create or replace function app_reap_workspace()` 段 |
| `0016_drop_legacy_email_policies.sql` | 清掉老模型的邮箱白名单策略（`*_auth` / `*_viewer_select`）：permissive 策略是 OR，白名单邮箱能绕过工作区隔离读全库 | 执行 `db/legacy/security-supabase-auth.sql` + `db/legacy/security-viewer.sql`（仅排查用） |
| `0017_billing_afdian.sql` | `workspaces.pro_until` 到期时间（过期自动回落 Free）；`afdian_orders` 订单台账（只 service_role）；`arena_my_plan()`；`arena_afdian_ingest_order()` / `arena_afdian_claim_order()` 核单发 Pro；金额/自选金额校验与幂等 | 见文件末尾回滚注释；`app_workspace_limit` 重跑 0006 |
| `0018_price_adjust.sql` | 调价：`app_afdian_order_days` 金额门槛改为年卡 ¥88×数量、月付 ¥9.9×数量、订阅 ¥9.9×月数，发放天数不变（365 / 30 天）；旧价订单仍可通过 | 重跑 `0017` 第 4 节恢复旧门槛 |
| `0020_vibepay.sql` | 支付宝即刻收直连（时长包）：`vibepay_purchases` 购买入口请求台账（只 service_role）；`arena_vibepay_sync()` 把 `purchase.consult` 返回的 `valid_until` 同步到 `workspaces.pro_until`（只延长不缩短，长期 Pro 不变） | 见文件末尾回滚注释：drop `arena_vibepay_sync` 与 `vibepay_purchases` |
| `0021_analytics.sql` | 轻量埋点表 `analytics_events`（只 INSERT、无 select 策略；`user_id default auth.uid()`；event / visitor_id 正则约束） | `drop table if exists analytics_events;` |
| `0022_paid_analytics.sql` | 付费成功事件 `paid`：`vibepay_purchases` 加归因列（`visitor_id` / `utm_*`）与 `paid_recorded_at` 去重列；`analytics_events_insert` 策略收紧为前端不能写 `paid`（只 service_role 写） | 见文件末尾回滚注释（drop 列 + 恢复 0021 的 insert 策略） |

### 开放注册怎么做（不用改代码）

```sql
-- 关掉邀请码：注册页的邀请码输入框会自动消失（前端读 arena_signup_config）
select arena_set_setting('signup_invite_required', 'false'::jsonb);
-- 想恢复到邀请制
select arena_set_setting('signup_invite_required', 'true'::jsonb);
-- 新号禁传图的时长，0 = 关掉
select arena_set_setting('new_account_upload_lock_hours', '0'::jsonb);
-- 同域名 24h 注册上限（开放注册后从 3 调到 50，否则 qq 邮箱用户会被挡）
select arena_set_setting('signup_free_domain_daily_limit', '50'::jsonb);
```

关掉邀请码后**仍然生效**的四道：CapTCHA（Cloudflare Turnstile，服务端 siteverify）、
一次性邮箱黑名单、同邮箱域名 24h 洪水限流（50 / 200）、free 套餐额度
（3 库 / 200 技巧 / 50 图 + 新号 24h 禁传图）。
只有 `service_role` 与 SQL 控制台能改，作者 JWT 调用返回 403。

### 0001 在多用户库上的已知坑

0001 的存量回填只在「全库恰好一个工作区」时才把域归位。生产库有两个 auth 用户 →
跑完 0001 会是两个工作区、域全挂空。**多用户库必须接着跑 0005**（它会认主并归位）。
新库（0 用户）没有这个问题。

### 老文件（不要在新库上跑）

`db/security-supabase-auth.sql`、`db/security-viewer.sql`、`db/setup-supabase-auth.sql`、
`db/migrate-2026-11-30-image-upload-auth.sql` 都是**迁移前**的邮箱白名单方案，
已被 `0003` / `0004` 取代。保留它们只用于回滚和多租户化之前的历史库。
新库的执行顺序是：`schema.sql` → `000*` 全部迁移。

## 验证

```bash
node scripts/check-tenant.mjs      # 30 条断言：跨工作区不能读/改/搬/覆盖图、视图不漏、新号禁传图
```

只对 staging 跑（脚本会建测试账号与测试数据），默认地址写死 staging ref，改地址必须显式传 `STAGING_URL`。

## 两条纪律

1. **`schema.sql` 是 v0 基线，不跟着迁移改**：当前库 = `schema.sql` + 全部 `000*`。
   哪天想把迁移折叠回基线，一次性重写 `schema.sql` 并在真库上验证重建，别每加一列改一次（两边同时维护必然漂移）。
2. **迁移只往前加**，不做 `drop table` / `drop column` 的破坏性动作；真要删，单独写一个编号文件并在 PR 里说明。
