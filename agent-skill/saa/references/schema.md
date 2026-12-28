# Skill Arena 数据结构详解（references）

> SKILL.md 的一页纸不够用时再读这里。数据源：本仓库的 `db/schema.sql`。

## 目录
1. [表：domains](#1-domains)
2. [表：tags](#2-tags)
3. [表：techniques](#3-techniques)
4. [表：battles（唯一事实表）](#4-battles)
5. [表：ratings（派生，禁手改）](#5-ratings)
6. [表：technique_parts / excluded_combos](#6-technique_parts--excluded_combos)
7. [视图](#7-视图)
8. [Elo 记账规则](#8-elo-记账规则)
9. [触发器行为](#9-触发器行为)
10. [域隔离机制（本项目核心）](#10-域隔离机制)
11. [PostgREST 访问约定](#11-postgrest-访问约定)

## 1. domains
| 列 | 类型 | 说明 |
|---|---|---|
| id | text，`^[a-z][a-z0-9_]*$` | 知识库 slug，如 `demo`、`work` |
| name | text unique(lower) | 知识库显示名 |
| emoji | text | 图标，默认 🏆 |
| description | text | 一句话说明 |
| sort_order | int | 切换器排序 |
| is_active | bool | false=归档（切换器不显示，数据保留） |

## 2. tags
| 列 | 类型 | 说明 |
|---|---|---|
| domain_id | text → domains | **主键的一半**：每个域有自己的标签体系 |
| id | text，`^[a-z0-9_]+$` | 标签 id；**跨域可复用**（两个域都可以有 `practice`） |
| label | text | 界面名；域内唯一（lower） |
| grp | text | 匹配维度（同组或 · 跨组且 · 悬空出局） |
| sort_order | int | 排序 |

主键 `(domain_id, id)`。用 REST 改/删标签**必须带 domain_id 条件**，否则可能命中其他域的同 id 标签。

## 3. techniques
| 列 | 类型 | 说明 |
|---|---|---|
| id | uuid | 主键 |
| domain_id | text → domains | 技巧归属域，写入时必填 |
| name | text | 技巧名；**域内唯一（lower）**，跨域允许重名 |
| detail / problem / source / note | text | 要点 / 解决什么问题 / 来源 / 备注 |
| expected_tags | text[] | 预计适用场景（**必须是本域标签**，触发器校验） |
| is_active | bool | false=归档 |
| image_url | text | 配图公开 URL（Storage 桶 `skill-arena`），网页选图与 AI 写的是同一列 |

### 图片（桶 skill-arena）

- 业务表只存 URL：`techniques.image_url` / `domains.image_url`；图本体在 Storage 桶里。
- 桶 `skill-arena`：public 读、≤5 MB、只收 webp/jpeg/png/gif；
  **写权限只给「登录 + 邮箱白名单」的用户**（`app_is_allowed()`），匿名一律被 RLS 拒。
- 桶内路径：`techniques/<uuid>/cover.<ext>` · `domains/<domain_id>/cover.<ext>`；
  重复上传即覆盖同一张。
- `image_url` 末尾带 `?v=<版本号>`（换图 = 新地址，绕开边缘缓存的旧图）；
  解析桶内路径时要把 `?v=` 去掉。

## 4. battles
| 列 | 类型 | 说明 |
|---|---|---|
| domain_id | text → domains | 冗余域列；触发器校验 a/b 技巧与 tag_ids 全部属本域 |
| a_id / b_id | uuid → techniques | 对战双方（RESTRICT：有对战不可删技巧） |
| result | text CHECK `a\|b` | 胜方，无平局 |
| tag_ids | text[] | 场景标签（触发器去重排序、校验属本域） |
| scenario_key | text | **触发器生成**：tag_ids 排序后 `+` 连接 |
| occurred_on | date | 对战发生日，默认今天 |
| note | text | agent 写入约定 `[agent]` 开头 |

## 5. ratings（派生，禁手改）
主键 `(technique_id, scenario_key)`。列：rating / battles / wins / losses / best_rating / last_battle_at。
域归属经 technique 传递。任何 battles 增删改触发该「域 × 场景」全量重放。

## 6. technique_parts / excluded_combos / pair_flags
- `technique_parts`：组合技父子（父子必须同域，触发器校验；防循环）。
  归属判据会把组合技递归展开到叶子技巧的 `expected_tags`（CLI 与网页同实现）。
- `excluded_combos`：双败排除「技巧 × 场景不适用」，不碰 battles/ratings；域经技巧传递。
  2026-11-26 起不再产生新记录（历史保留），新出口改走下面的计数降权。
- `pair_flags`：主键 `(domain_id, a_id, b_id, scenario_key)`，`a_id < b_id` 归一化。
  `skip_count` = 这一对在该场景被判「比不出 / 都不行」的次数；抽签按 **N/(N+1) 跳过概率**降权（永不硬封）。
  写入走 RPC `arena_bump_pair_flag(p_a, p_b, p_scenario_key)`（原子 upsert，返回新次数，域由技巧推导）；
  撤销 = 删除该行；**真打了一场（写 battles）时触发器自动清零**。

## 7. 视图
- `leaderboard`：+ `domain_id` 列。`?domain_id=eq.demo&scenario_key=eq.tag_a+tag_b&order=rating.desc`
- `scenario_stats`：按 (domain_id, scenario_key) 分组；`tag_ids` 列在这里（leaderboard 没有），
  「含更细场景」就是用它做 `tag_ids=cs.{a,b}` 找键、再回查 leaderboard。
  注意场景键里有 `+`，拼查询串必须走 URL 编码，否则 PostgREST 把 `+` 当空格、静默返回空。
- `technique_rating_stats`：每技巧跨场景汇总（overall_rating 场次加权）。
- `tag_usage_stats`：域内标签用量。
- `domain_stats`：域级统计（technique_count / battle_count / tag_count / last_battle_at）——`saa domains` 数据源。
全部 security_invoker，RLS 穿透生效。

## 8. Elo 记账规则
- 初始 1500，整数。
- `E_A = 1/(1+10^((R_B-R_A)/400))`，胜 S=1 负 S=0（无 0.5）。
- `R' = R + K×(S−E)`；K 按该技巧在该域该场景已战场次：`<10 → 48`，`<30 → 32`，`≥30 → 20`。
- 重放顺序：occurred_on → created_at → id。

## 9. 触发器行为
| 触发器 | 时机 | 干什么 |
|---|---|---|
| battles_normalize_trg | BEFORE INSERT/UPDATE | tag_ids 去重排序、校验标签属本域、校验技巧属本域、生成 scenario_key |
| battles_recompute_trg | AFTER INSERT/DELETE/UPDATE | 对受影响的每个「域 × 场景」全量重放 ratings |
| techniques_normalize_tags_trg | BEFORE INSERT/UPDATE | 校验 expected_tags 属本域 |
| technique_parts_domain_trg | BEFORE INSERT/UPDATE | 父子同域校验 |
| technique_parts_cycle | BEFORE INSERT/UPDATE | 防循环组合 |

结论：agent 插 battles 只需 `domain_id, a_id, b_id, result, tag_ids` 五个字段，其余可选或自动。

> ⚠️ `context` 列已于 2026-11-26 删除（`db/migrate-2026-11-26-drop-context.sql`）。
> 旧脚本往这里传 `context` 会 400（PGRST204）——这正是过去 AI 记分不通的原因。要备注请用 `note`。

## 10. 域隔离机制（本项目核心）
- 所有业务表带 `domain_id`（ratings/excluded_combos/parts 除外——经 technique 传递）。
- **arena_recompute_scenario(p_domain_id, p_scenario_key)**：重放带域参数；
  同名场景键（如两个域都有 `practice+match`）积分完全独立。
  关键差异：旧版按 scenario_key 全局重放，多域会串场；本版按域限定，已修。
- 验证方法（SQL）：两个域造相同 tag_ids 打不同场次，对比 `leaderboard` 的 domain_id 分组结果。

## 11. PostgREST 访问约定
- 基址 `$SAA_URL/rest/v1/`，头：`apikey` + `Authorization: Bearer`（service_role 绕过 RLS）。
- 运算符：`eq.` / `in.(a,b)` / `cs.{a,b}` / `or=(a_id.eq.x,b_id.eq.x)` / `ilike.*词*`。
- 无域列表（ratings/excluded_combos/technique_parts）要按域过滤时用嵌入过滤：
  `ratings?select=...&techniques.domain_id=eq.demo`（**select 里必须带 `techniques!inner(domain_id)`**，
  否则 PGRST108；technique_parts 有双外键歧义，要写全
  `techniques!technique_parts_parent_id_fkey!inner(domain_id)`，PGRST201）。
- 写入：POST 体是 **JSON 数组** `[{...}]`（批量）或对象（单条），头带 `Prefer: return=representation`。
- 分页上限 1000：导出全量 `limit=1000&offset=N` 循环。
- RLS：主白名单 `app_allowed_email()` 读写、viewer 白名单只读、匿名全拒；service_role 绕过一切（慎用）。

## 12. CLI 与网页的算法对齐

| 能力 | 网页 | CLI |
|---|---|---|
| 场景键 / 标签去重 | `src/db/normalize.js` | `scripts/lib/arena-core.mjs` |
| 匹配度排序（维度命中） | `dimScore` | 同 |
| 组合技归属展开 | `src/lib/tech-domain.js` | 同（另有组合技递归版） |
| 抽签（排序+轮转+软避让） | `normalize.js` 的 `pickTwo` | 同 |
| 记分 | 只写 battles | 只写 battles |

`npm run check-agent` 会用随机夹具对比两侧输出，不一致即失败——改任何一边都要跑它。
bash 引擎（`saa.sh`）用 jq 实现同一套规则；唯一差别是同分同场次时的并列顺序（中文拼音 vs 字符码）。
