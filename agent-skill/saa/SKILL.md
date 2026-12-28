---
name: saa
description: 操作 Skill Arena 通用技巧竞技场的全部业务：查/建知识库、查技巧库、录技巧、抽对战组合、当裁判记胜负（Elo 自动结算）、记「比不出」降权、看积分榜与战史、导出备份。凡是用户提到 Skill Arena / 竞技场 / 技巧对战 / 积分榜 / Elo / 给技巧记分 / 模拟对比 / 录入胜负 / 让 AI 当裁判评测技巧 / 建新知识库 / 把技巧库里谁更强排出来，即使没明说"数据库"或"前端"，也必须使用本 skill。它提供一条命令行的完整通道，效果等同人在网页上操作，且可批量。不要在没读本文件前直接调 REST 接口。
---

# Skill Arena · Agent 操作手册

一条命令操作整个竞技场：`bash scripts/saa <命令>`，输出一律 JSON。

**你能做的事 = 网页能做的全部**（建库、录技巧、抽签、判胜负、记「比不出」、看榜、改判、导出），
外加网页做不到的批量与脚本化。**之前 AI 只能读不能写**（旧脚本记分会 400 报错），现在读写都通。

## 30 秒装上

```bash
bash agent-skill/saa/install.sh .        # 复制到 skills/saa/、写 AGENTS.md 指引、自检
# 密钥（任一方式，别写进仓库）：
export SAA_KEY=<实例管理员密钥>          # 或
~/.local/bin/cred init --name skill-arena.service_role --value-stdin
bash skills/saa/scripts/saa check --deep # 返回 "ok": true 即可用
```

**从网页「交给你的 AI」来的长期凭证**：网页复制内容里会先写 `~/.saa/url`、`~/.saa/anon`，
再执行 `saa handoff <一次性交接码>`；它会把独立 AI 会话的 access token + refresh token
写进 `~/.saa/key`、`~/.saa/refresh`（600）。之后只要密钥角色是 `authenticated` 且这两个文件在位：
access token 快过期（60 秒内）或请求遇到 401，CLI 会自动用 refresh token 换新并写回，
**不用每小时回网页重新复制**。`~/.saa/refresh` 与 key 一样是长期凭证，任何输出都不许回显。

> **钥匙的边界**：`SAA_KEY` 用 service_role 时 = 这个实例的管理员钥匙，**绕过所有租户隔离**。
> 它只适合「这个实例只有你一个人用」（自己部署、自己玩）。一旦实例给了别人用，
> 只能发他们**自己账号**的 access token，绝不能发这把——拿到它的人能读写所有人的数据。
> service_role 模式不会触发自动续期（不会动 ~/.saa/refresh）。
>
> **账号 token（authenticated）同样能写**，包括 `domain-add` 建库、录技巧、判胜负：
> 写权限由库里的 RLS 按工作区判定（`domains_insert` 允许 owner/member 在自己工作区内建库，
> 业务表走 `app_can_write_domain()`），CLI 不再按「只有 service_role 能写」在客户端拦截。
> 唯一前提是这个账号已经开通工作区（登录时自动开通；历史账号可跑一次
> `db/migrations/0019_domain_create_permission.sql` 补齐）。

## 系统一页纸

- **知识库（domains）**：每个域一套独立的标签/技巧/对战/积分，域与域之间数据完全隔离。
  除 domains / domain-add 外，所有命令都可带 `--domain X`（缺省读 `SAA_DOMAIN`，再缺省取第一个活跃域）。
- **技巧（techniques）**：一条可执行要点。`expected_tags` = 预计适用场景；`is_active=false` 为归档。
- **标签（tags）**：域内自有体系，主键 `(domain_id, id)`；`grp` 是匹配维度。
- **场景（scenario）**：没有场景表，场景 = 一组标签 id，`scenario_key` 由数据库生成（排序后 `+` 连接）。
- **对战（battles）**：唯一事实表。无平局，`result` 只能 `a` / `b`。
- **积分（ratings）**：`技巧 × 场景` 的 Elo，1500 起步，K=48/32/20。
  **由触发器从 battles 全量重放自动维护——插入一条对战，积分自己就对了。**

## 命令

| 分组 | 命令 |
|---|---|
| 知识库 | `domains` · `domain-add --name "示例知识库" [--id demo] [--emoji 📁] [--desc ...] [--tag "标签A@维度"]` · `domain-edit [--name/--emoji/--desc/--sort/--active]` · `domain-delete --yes` |
| 标签 | `tags [--usage]` · `tag-add --label "标签A" [--id tag_a] [--grp 维度] [--aliases 别名1,别名2]` · `tag-edit --id tag_a [...]` · `tag-delete --id tag_a --yes [--force]` |
| 技巧 | `techniques [关键词] [--tag id,id] [--all] [--limit N]` · `tech-get <uuid\|名称>` · `tech-add --name ... [--detail/--problem/--source/--note/--tag]` · `tech-edit <uuid\|名称> [...]` · `tech-archive` / `tech-restore` · `tech-delete --yes` |
| 组合 | `part-add <父技巧> <子技巧> [--note ...]` · `part-del <父技巧> <子技巧> --yes` |
| 图片 | `image-upload <file> --technique <uuid\|名称>` · `image-upload <file> --domain-cover [--domain X]` · `image-clear --technique ... \| --domain-cover [--keep-object]` |
| 对战 | `pair [--tag id,id] [--mode high\|recent] [--exclude uuid] [--no-state]` · `vote --a <id> --b <id> --winner a\|b --tag id,id [--date] [--note]` · `skip --a <id> --b <id> --tag id,id` · `avoid [--tag]` · `avoid-clear --a --b --tag` · `battle-delete <uuid> --yes` · `battle-result <uuid> --winner a\|b --yes` |
| 统计 | `leaderboard [--tag id,id] [--limit N] [--sort rating\|win_rate\|battles] [--exact]` · `stats [--tag]` · `battles [--technique <id>] [--tag] [--limit N]` |
| 运维 | `check [--deep] [--write]` · `whoami` · `handoff <交接码>` · `export [--out file.json]` · `import <file.json> --yes` |

技巧参数支持**写名称也能定位**（`--a "收下巴"`），不用手抄 uuid；重名会报错并列出候选 id。

## 四个典型流程

**① 让 AI 当裁判，给一个场景记几场**
```bash
bash scripts/saa pair --domain demo --tag tag_a,tag_b     # 拿到 a/b 两条（含 name/detail/rating）
# 读懂两条的要点，判定谁更管用（判据：更具体、更可执行、副作用更小）
bash scripts/saa vote --domain demo --a <a.id> --b <b.id> --winner a \
  --tag tag_a,tag_b --note "[agent] A 给了可执行的落点，B 只有口号"
# 返回 latest_ratings（数据库算好的）——顺手汇报积分变化
```

**② 建一个新知识库并灌入技巧**（本项目最典型用法）
```bash
bash scripts/saa domain-add --name "我的知识库" --emoji 📁 --tag "标签A@维度,标签B@维度,标签C@维度"
bash scripts/saa tech-add --domain 我的知识库 --name "技巧一" --detail "..." --tag 标签A
bash scripts/saa pair --domain 我的知识库 --tag 标签A,标签B && bash scripts/saa vote ...
bash scripts/saa leaderboard --domain 我的知识库 --tag 标签A,标签B
```

**③ 两条技巧都说不清谁强 → 记「比不出」**
```bash
bash scripts/saa skip --a <id> --b <id> --tag tag_a,tag_b
# 返回 skip_count 与跳过概率。只降权（N/(N+1)），不写对战、不动积分；将来真判出胜负会自动清零
```

**④ 查「这个场景谁最强 / 哪个域最热闹」**
```bash
bash scripts/saa leaderboard --domain demo --tag tag_a,tag_b --sort win_rate --limit 5
bash scripts/saa stats --domain demo          # 各场景对战量
bash scripts/saa domains                          # 全局概览
```

**⑤ 给技巧配图（AI 也能传）**
```bash
bash scripts/saa image-upload ./cover.webp --technique "技巧名"   # 传公开桶 + 写 image_url
bash scripts/saa image-upload ./cover.webp --domain-cover --domain demo
bash scripts/saa image-clear --technique "技巧名"                  # 解绑并删桶内对象
```
桶 `skill-arena` 公开读、≤5 MB、只收 webp/jpeg/png/gif；命令会读回公开 URL 校验字节数，
任一步失败都会报错而不是只写半截。网页技巧详情/对战卡会直接显示这个 URL。

配图是**网页和 AI 同一个位置**：网页上选图也传到这个桶、写同一列 `techniques.image_url`，
谁后写谁生效。`image_url` 末尾带 `?v=<版本号>`（换图就是新地址，绕开边缘缓存的旧图），
解析桶内路径时要把它去掉。

**批量录入**：逐条 `tech-add`，再逐条 `vote`，每条都看返回值——失败即停，别整批盲发
（数据库拒绝时，整批 POST 分不清哪条脏了）。

## 抽签规则（与网页同一套，不要自己发明）

`pair` 不是随机抽：先在「属于该场景」的活跃技巧里按**匹配度**排序（技巧适用标签覆盖场景的维度越多越靠前），
再按档位比次键（`high`=该场景积分，`recent`=新录入优先），然后从轮转指针取相邻两条。
被判过「比不出」的组合按 N/(N+1) 概率跳过（1 次 50%，3 次 75%），但永不硬封。
同一个场景连续抽会依次轮转，不会反复给你同一对。

## 硬约束（违反会污染数据或丢审计）

1. **绝不直接写 `ratings`**。它是触发器从 battles 重放的产物，手改会被无声覆盖。要改积分 = 插入/删除对战。
2. **删改对战 = 改历史**，会触发该「域 × 场景」全量重算：先 `battle-delete <id>` 不带 `--yes` 看清单，确认再加。
3. `result` 只有 `a`/`b`，无平局是设计决策，别造 0.5。
4. `--tag` 必须是该域真实存在的标签 id（`tags` 取）；标签必须属于该域（数据库会校验）。
5. 技巧有对战记录时删不掉（RESTRICT）→ 用 `tech-archive`。删库用 `domain-delete`（不可撤销），下架用 `domain-edit --active false`。
6. `SAA_KEY` 用 service_role 时是**实例管理员钥匙**：它绕过所有 RLS，等价于整库读写权。
   三条铁律：不进对话原文、不进 git、不写脚本字面量；泄露立即去
   Supabase Dashboard 轮换。**共享实例不要发这把钥匙**，改为让对方用自己的账号 token
   ——账号 token 是 `authenticated`，写权限由 RLS 按工作区收敛，建库/录技巧都能正常做。
7. agent 提交的对战，`--note` 以 `[agent]` 开头附一句理由——人机操作的唯一区分痕迹，审计全靠它。

## 引擎与故障

`scripts/saa` 是唯一入口：有 Node ≥18 就用 Node 引擎（与网页算法逐函数一致），
没有则自动回落 `scripts/saa.sh`（curl + jq）。想强制：`SAA_CLI=bash`。
两条路径命令、语义、输出结构一致；唯一差别是**同分同场次时的并列顺序**（网页按中文拼音、bash 按字符码），不影响积分。

- `check --deep` 全绿才算装好；`check --write` 会建一个临时域跑完整写路径再删干净（好-验-删）。
- 报「当前密钥角色是 anon」= 填了 anon key，写不进库；自己一个人的实例换 service_role，
  共享实例换自己账号的 access token（别用 service_role）。
- 报 HTTP 401/403 = 密钥过期或地址不对；HTTP 400 带 `code` = 参数/标签不属于本域。
  如果账号会话的自动续期也失败（`~/.saa/refresh` 被撤销或过期），请用户重新点网页「交给你的 AI」复制一份新的。

## 深入资料

表结构全解、Elo 公式、触发器与域隔离机制 → `references/schema.md`。
