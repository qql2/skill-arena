# Skill Arena · 通用技巧竞技场

**多知识库**的技巧排行系统：把任意领域的技巧两两放进具体场景里对决，按 **Elo 积分**评出「在什么场景下，什么技巧对你真正管用」。

许可 [AGPL-3.0](LICENSE)：自用、自托管、改造都自由；拿它对外提供在线服务则须同样开源。闭源商用另谈。

支持项目 · 爱发电：<https://afdian.com/a/skillarena>

任何「同一件事有好几种做法」的领域都适用：建一个知识库，把自己的做法一条条记成技巧，
再挑几个具体场景让它们两两对决——Elo 会告诉你，在这个场景下哪一条是真的管用。

仓库不带任何示例数据：知识库、标签、技巧全部由你自己建。

## 架构

```
纯静态前端（React 19 + Vite）
   │  原生 fetch，零 SDK
   ▼
PostgREST 协议（Supabase / 自建均可）
   ▼
PostgreSQL：domains 知识库 + battles 对战账本 + ratings 积分榜（触发器自动重放维护）
部署：Cloudflare Pages
```

## 多知识库（本项目核心）

- `domains` 表：每个知识库一套独立的技巧/标签/对战/积分，互不串场
- 顶栏下拉随时切换；「知识库」页可新建（名称 + 图标 + 描述）、归档、恢复
- 场景键（scenario_key）只在域内唯一：两个域都有「实战」标签也不会混淆积分
- 积分重放引擎按「域 × 场景」重放，同名场景键跨域隔离（有 SQL 级测试验证）

## 自己部署（三步：装依赖 → 建库 → 上线）

### 1. 跑起来

```bash
git clone <这个仓库> && cd skill-arena
npm ci                          # Node 22+（ts-fsrs 声明要 24，只会警告，功能不受影响）
cp .env.example .env.local       # 填下面两个值；不填就是本地模式（数据只存浏览器）
npm run dev
```

- `VITE_DB_URL`：Supabase 项目地址，如 `https://abcdefgh.supabase.co`（只填域名，自动补 `/rest/v1`）
- `VITE_DB_KEY`：项目的 publishable / anon key（公开值，真正的访问控制靠 RLS）
- `VITE_TURNSTILE_SITE_KEY`：可选，人机验证 site key

### 2. 建库（Supabase 为例）

新建项目 → 拿 Project URL 和 key → 在 SQL Editor 里按顺序整份执行：

```
db/schema.sql → db/migrations/0001…0017.sql（升序）
```

- `0005` 是存量数据迁移，新库跑它会打一条 notice 后自己跳过，不算失败
- `0009` 要 `pg_cron`（Supabase 自带）。自建 Postgres 没有这个扩展时会降级成提示，
  清扫函数照样建好，用外部 cron 每天跑 `select public.app_purge_unconfirmed_users(7)` 即可
- ⚠️ `db/RESET-DANGER.sql` 会 drop 全部业务表

有 Management API token 时可以用脚本代跑 DDL：`POST /v1/projects/<ref>/database/query`。

### 2b. 建库（不想用 Supabase：本机 PostgreSQL + PostgREST）

一个命令起全套（PG 15 + PostgREST + nginx，库与表结构自动初始化）：

```bash
cd deploy/docker && docker compose up -d --build
# 打开 http://localhost:8080
```

- 这是**单用户模式**：没有登录墙，`db/security-postgrest.sql` 会关掉 RLS。
  只在本机或可信内网用，别把 8080 暴露到公网
- 多人共用请走上面的 Supabase 登录模式（RLS 靠 `auth.uid()` 判归属）
- 手工跑（不用 Docker）的顺序见 `deploy/postgrest.conf.example` 顶部注释

### 3. 认证设置（不改这步，邮件链接会把人送回登录页）

| 位置 | 要设成 |
|---|---|
| Authentication → URL Configuration → Site URL | 你的站点地址（如 `https://arena.example.com`） |
| Authentication → Email Templates（Confirm signup / Reset password / Change email） | 链接**必须**改成 `{{ .SiteURL }}/#/verify?token_hash={{ .TokenHash }}&type=signup`（recovery / email_change 同理）。**默认模板会把 token 塞进 URL fragment，与本站 hash 路由冲突，点开只会落在登录页** — 详见 [docs/email.md](docs/email.md) |
| Confirm email | 想省掉验证就关掉（注册即登录）；开着更安全，但必须先把上面模板改好 |
| Captcha（可选） | 配了 Turnstile 才开；同时把库里 `signup_captcha_required` 置 `true`，两处必须一致 |

忘了改模板的症状：注册能成、邮件也发了，但点链接回到登录页；**重置密码则完全走不通**。

### 4. 注册开关

新库默认**开放注册**（`signup_invite_required=false`、`signup_captcha_required=false`），
装完就能用。想改成内测制：

```sql
update app_settings set value = 'true'::jsonb where key = 'signup_invite_required';
select arena_create_invite('内测第一批', 5, 30);   -- 参数：备注、可用次数、有效天数；返回明文码（只显示这一次）
```

> 有的部署会把 `captcha=true` 显式写进库里，新装库不会继承这个值，按需自己设。

### 5. 上线

- 手动：`npm run build && npx wrangler pages deploy dist --project-name=<你的项目名>`
- CI：仓库变量 `VITE_DB_URL`、`VITE_DB_KEY`（可选 `TURNSTILE_SITE_KEY`），
  密钥 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`。
  **没配这两个密钥时 workflow 只构建不部署**，不会红叉
- 非 `main` 分支会部成 Pages 预览（`*.pages.dev`，noindex，地址见 Actions summary）

### 6. 自检

```bash
npm run check-db        # 连库 + 表结构/权限是否对
npm run check-agent     # CLI 与网页算法等价 + 只读连通
npm test                # 前端纯函数单测
```

## 配置速查

| 变量 | 作用 | 缺省 |
|---|---|---|
| `VITE_DB_URL` | 数据库地址 | 空 = 本地模式 |
| `VITE_DB_KEY` | publishable / anon key | 空 = 本地模式 |
| `VITE_AUTH` | `auto` / `none`（不要登录墙） | `auto` |
| `VITE_AUTH_URL` | 认证服务地址，默认从 `VITE_DB_URL` 推导 | 自动 |
| `VITE_TURNSTILE_SITE_KEY` | 人机验证 site key（公开值） | 空 = 不显示 |

## 接入 AI（CLI + Skill，不用 MCP）

AI 助手可以像人一样操作整个竞技场：查库、建知识库、录技巧、抽对战、当裁判记分、看积分榜。
通道是一份 `SKILL.md` + 一条命令，装完即用：

```bash
bash agent-skill/saa/install.sh .          # 复制到 skills/saa/、写 AGENTS.md 指引、自检
export SAA_URL=https://<你的项目>.supabase.co   # 也可写进 ~/.saa/url
export SAA_KEY=<service_role>                    # 或 ~/.local/bin/cred init --name skill-arena.service_role
bash skills/saa/scripts/saa check --deep   # "ok": true 即接通
bash skills/saa/scripts/saa pair --domain demo --tag tag_a,tag_b
```

**为什么是 CLI 而不是 MCP**：MCP 的工具定义（名称 + 描述 + JSON Schema）会常驻上下文，
20 多条命令量级要几千 token，还要额外跑一个 server、每个宿主各配一次。
这里的操作是「单一数据库 CRUD + 一个抽签算法」，CLI 只在真正执行时占用 token，
任何能开 shell 的 agent 都能接，没有常驻成本。Skill 负责"让 agent 知道有这条路、以及怎么用"，CLI 负责执行。

关键设计：**AI 与网页共用同一份算法**（匹配度排序、轮转、N/(N+1) 软避让、Elo 预览都在 `src/db/normalize.js`，
CLI 侧镜像到 `agent-skill/saa/scripts/lib/arena-core.mjs`，`npm run check-agent` 做等价性校验）。
所以 AI 抽出来的对、判出来的分，与人在网页上操作完全一致。

- 命令全表与使用流程：`agent-skill/saa/SKILL.md`
- 数据结构 / Elo / 触发器：`agent-skill/saa/references/schema.md`
- 自检（含算法等价 + 只读连通）：`npm run check-agent`
- 图片上云链路自检（登录 → 上传 → 公开读 → 删除）：`npm run check-images`

**配图也共用同一位置**：网页上选的图和 AI 传的图都进 Storage 桶 `skill-arena`、
都写 `techniques.image_url`，谁后写谁生效 —— 换设备、换浏览器看到的都是同一张图。

## 安全

- 登录墙：Supabase Auth；注册可开可关（`app_settings.signup_invite_required`）
- 多租户隔离在 RLS 层：每张表按「这条数据属于哪个知识库、我有没有那个工作区的权限」判定
  （`app_can_read_domain()` / `app_can_write_domain()`），不是按邮箱白名单
  - 早期那套「邮箱 == 白名单就能读写全库」的策略已废弃，`0016` 会把它们从库里删干净
- 只读访客 = `workspace_members.role='viewer'`，只能看不能改
- 配额与限流在库层：`app_plan_limits`（free / pro）、同域名每日注册上限、新账号 24h 禁传图
- anon key 公开无害（访问控制靠 RLS），service_role 绝不进前端

## 目录结构

```
db/            schema.sql（域化模型）· migrations/ · RESET-DANGER.sql（会 drop 全部业务表）
src/
  db/          数据访问层：providers/postgrest.js（域过滤注入点）+ local.js
  lib/store.jsx 全局状态（含当前域上下文 + switchDomain）
  views/       Arena / Leaderboard / Techniques / Scenarios / History / Domains(知识库页)
agent-skill/   saa/ = AI 通道（SKILL.md + 命令行工具，装给任意 agent）
scripts/       check-db.mjs / check-agent.mjs 自检
```

## 安全红线

- 前端只内建 **anon key**（公开设计，真正的访问控制靠 RLS）；service_role 绝不出现在仓库/前端/日志
- `agent-skill/saa` 的 `.saa-key` 已被 .gitignore 排除；发现误提交立即去 Supabase Dashboard 轮换密钥
- 万一 service_role 泄露：Supabase Dashboard → Project Settings → API → Rotate service_role key

## 参与开发

- 移动端按 390 宽自测；交付前用真浏览器把关键流程走一遍
- 风格交给 prettier + eslint，别在 PR 里夹带格式化
- 提交信息写清「为什么」，改动尽量小、能单独回滚

## 许可

[AGPL-3.0](LICENSE)。

- 自托管、改造、内部使用：随意，不用公开你的修改
- 拿它对外提供在线服务：AGPL 要求你把改动同样以 AGPL 公开
- 需要闭源改造或商业授权：mailto:uuzSama001@foxmail.com
