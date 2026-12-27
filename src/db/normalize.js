/**
 * 领域规则（纯函数）—— 两种 provider 共用，保证「本地模式」和「数据库模式」结果一致。
 * 这里的规则必须和 db/schema.sql 里的触发器保持一致：
 *   - 标签去重 + 按 id 排序
 *   - scenario_key = 排序后的标签 id 用 + 连接
 *   - Elo：初始 1500；E = 1/(1+10^((R_对-R_己)/400))；K 按已战场次 48/32/20
 */

/** 对战结果：a = A 胜，b = B 胜（对比类判定二选一，无平局） */
export const BATTLE_RESULT = { a: 'a', b: 'b' }

export const RESULT_LABELS = { a: 'A 胜', b: 'B 胜' }

export const START_RATING = 1500

/** 去重 + 排序（与 SQL 里 array_agg(distinct t order by t) 等价） */
export function normalizeTagIds(tagIds) {
  return [...new Set((tagIds || []).filter(Boolean))].sort()
}

/** 场景键：规范化后的标签 id 用 + 连接，例如 tag_a+tag_b */
export function scenarioKeyOf(tagIds) {
  return normalizeTagIds(tagIds).join('+')
}

/**
 * 组合键：一对技巧的稳定标识，A/B 顺序无关。
 * 与 SQL 的 `check (a_id < b_id)` 同一字节序比较（uuid 全是 ASCII 十六进制 + 连字符）。
 */
export function pairKeyOf(aId, bId) {
  if (!aId || !bId) return ''
  return aId < bId ? `${aId}|${bId}` : `${bId}|${aId}`
}

/**
 * 组合避让的保留概率：1/(1+N)。
 * 用户裁定「标准档」：点 1 次后这对仍有 50% 概率被抽到，2 次 33%，3 次 25%，5 次 17%。
 * 即跳过概率 N/(N+1) —— 次数越多越不容易出现，但永远留一线（不是硬排除）。
 */
export function pairAvoidKeepProb(count) {
  return 1 / (1 + (Number(count) || 0))
}

// ---------------------------------------------------------------------------
// 维度化匹配度打分（只用于排序，不决定归属）
// ---------------------------------------------------------------------------
// 归属判据已统一到 lib/tech-domain.js 的 techniqueBelongsToScenario（场景 ⊆ 技巧适用标签），
// 这里只保留「哪条更对题」的打分：
// 技巧的 expected_tags 按标签分组（tags.grp）拆成维度：
//   · 技巧在某维度没选标签 → 通配（该维度不设限）
//   · 技巧在某维度选了 1..n 个标签 → 场景该维度的标签至少命中其一（组内或）
//   · 命中维度数 ≥ 1（全通配不算命中，防毫无关系的技巧放水）
// 例：场景=标签A+标签B（维度一/维度二两维）——
//   技巧[标签A,标签C]（维度一:{标签A,标签C}，维度二通配）→ 命中 1 维
//   技巧[标签A,标签B]（维度一:{标签A}×维度二:{标签B}）→ 命中 2 维，更专注
//   技巧[标签D]（维度二:{标签D}）→ 维度二没命中 → 0 维

/** 标签 id 集合按维度分组：Map(grp → Set(tagId))。查不到 grp 的标签（已删/脏数据）自成一维，防误通配 */
function groupByGrp(tagIds, tagsById) {
  const map = new Map()
  for (const id of tagIds || []) {
    if (!id) continue
    const grp = tagsById?.get(id)?.grp || `#${id}`
    if (!map.has(grp)) map.set(grp, new Set())
    map.get(grp).add(id)
  }
  return map
}

/** 维度命中统计：{hits 命中维度数, values 命中维度上的取值总数}（徽标与打分共用） */
export function dimHitStats(t, selectedTags, tagsById) {
  const sel = groupByGrp(selectedTags, tagsById)
  const exp = groupByGrp(t?.expected_tags, tagsById)
  if (!sel.size || !exp.size) return { hits: 0, values: 0 }
  let hits = 0
  let values = 0
  for (const [grp, selIds] of sel) {
    const expIds = exp.get(grp)
    if (!expIds) continue
    let hit = false
    for (const id of selIds) {
      if (expIds.has(id)) { hit = true; break }
    }
    if (!hit) continue
    hits += 1
    values += expIds.size
  }
  return { hits, values }
}

/**
 * 维度化打分（智能/匹配档排序键，打过档次键同源）：
 *   主键 = 命中维度数 × 1000（约束越对题越优先）
 *   次键 = -命中维度上的取值总数（同维数下取值少的更专注：单取值 > 枚举）
 * 未命中 / 无标签 → 0。
 */
export function dimScore(t, selectedTags, tagsById) {
  const { hits, values } = dimHitStats(t, selectedTags, tagsById)
  return hits * 1000 - values
}

/**
 * 抽签：从候选池里取两条（网页与 CLI 共用同一份实现）。
 *
 * 规则（2026-11-26 用户裁定，CLI 侧 saa.mjs 只是调用本函数）：
 *   1. 排序：匹配度（dimScore）降序 → 档位次键（高分 = 该场景积分，最近 = 创建时间）→ 名称
 *   2. 轮转：从 offset 指针处顺延取相邻两条（点「换一组」/投票后 +1）
 *   3. 软避让：这一对在该场景被判「比不出 / 都不行」N 次 → 以 1/(1+N) 概率放行，否则顺延，
 *      最多试 MAX_AVOID_TRIES 对；刚点过的那一对（skipPair）本次必须换掉；
 *      池里只有两条时避让必须放行（宁可抽到，不能抽空）
 *
 * web 端 offset 存在内存 ref、随机数用 Math.random；CLI 把两者做成入参便于复现。
 */
export const MAX_AVOID_TRIES = 3

/**
 * 高分档排序权重：本场景已有战绩的技巧整体排在「无战绩」之前，组内再按积分降序。
 * 量级远高于 dimScore（hits*1000 - values），确保积分真正的排序主导权。
 */
export const DIM_RATED_BOOST = 1e6

export function pickTwo(candidates, ctx = {}) {
  if (!candidates || candidates.length < 2) return null
  const {
    mode = 'high',
    selectedTags = [],
    ratingMap = null,
    offset = 0,
    tagsById = null,
    avoidCount = null,
    skipPair = null,
    lastPair = null,
    random = Math.random,
  } = ctx
  const last = lastPair
  const sameAsLast = (a, b) =>
    last && ((last.a === a.id && last.b === b.id) || (last.a === b.id && last.b === a.id))
  const isSkipPair = (a, b) =>
    Boolean(skipPair) &&
    ((skipPair[0] === a.id && skipPair[1] === b.id) || (skipPair[0] === b.id && skipPair[1] === a.id))
  const countOf = (a, b) => (avoidCount ? avoidCount(a.id, b.id) : 0)

  // 高分档：本场景已有对战记录的技巧即便「预计适用场景」与当前场景不一致，也按已上榜对待，
  // 整体排到「无战绩」之前，组内按本场景积分降序；否则它的匹配度低于预计适用命中的技巧，
  // 会被排到队尾，积分第一也永远抽不出来（2026-12-18 用户反馈）。
  const dimOf = (t) => {
    if (mode === 'high' && ratingMap?.has(t.id)) return DIM_RATED_BOOST
    return dimScore(t, selectedTags, tagsById)
  }
  const subOf = (t) =>
    mode === 'recent'
      ? new Date(t.created_at || 0).getTime() || 0
      : (ratingMap?.get(t.id) ?? START_RATING)
  const sorted = [...candidates].sort((a, b) => {
    const byDim = dimOf(b) - dimOf(a)
    if (byDim) return byDim
    const bySub = subOf(b) - subOf(a)
    if (bySub) return bySub
    return String(a.name).localeCompare(String(b.name), 'zh-Hans-CN')
  })
  const n = sorted.length
  if (n === 2) return [sorted[0], sorted[1]]

  const step = (((offset ?? 0) % (n - 1)) + (n - 1)) % (n - 1)
  const pickWithAvoid = (start) => {
    let fallback = null
    for (let t = 0; t < MAX_AVOID_TRIES; t += 1) {
      const a = sorted[(start + t) % n]
      const b = sorted[(start + t + 1) % n]
      if (a.id === b.id || isSkipPair(a, b)) continue
      const c = countOf(a, b)
      if (!c) return [a, b]
      if (!fallback || c < fallback.c) fallback = { a, b, c }
      if (random() < pairAvoidKeepProb(c)) return [a, b]
    }
    return fallback ? [fallback.a, fallback.b] : [sorted[start % n], sorted[(start + 1) % n]]
  }

  const pair = pickWithAvoid(step)
  if (!sameAsLast(pair[0], pair[1])) return pair
  return pickWithAvoid((step + 1) % (n - 1))
}

/** 判断一条记录的标签是否包含目标场景的全部标签（「含更细场景」用） */
export function containsAllTags(recordTagIds, wantedTagIds) {
  const set = new Set(recordTagIds || [])
  return (wantedTagIds || []).every((t) => set.has(t))
}

/* -------------------------------------------------------------------------- */
/*                              Elo 积分（预览用）                              */
/* -------------------------------------------------------------------------- */

/**
 * K 因子：与 db/schema.sql 的 arena_k_factor() 一致。
 * <10 场 48（新秀快速定位），<30 场 32，≥30 场 20（排名稳定）。
 */
export function kFactor(completedBattles) {
  const n = Number(completedBattles) || 0
  if (n < 10) return 48
  if (n < 30) return 32
  return 20
}

/** 期望胜率 E = 1 / (1 + 10^((R_对手 − R_自己)/400)) */
export function expectedScore(myRating, opponentRating) {
  return 1 / (1 + Math.pow(10, (opponentRating - myRating) / 400))
}

/**
 * 一场对战双方的积分变化（四舍五入取整，与 SQL 的 round() 一致）。
 *   result: 'a' | 'b'
 * 返回 { deltaA, deltaB }。
 * 仅用于界面即时反馈；真正积分由数据库触发器重放维护。
 */
export function eloDelta({ ratingA, battlesA, ratingB, battlesB, result }) {
  const kA = kFactor(battlesA)
  const kB = kFactor(battlesB)
  const eA = expectedScore(ratingA, ratingB)
  const sA = result === 'a' ? 1 : 0
  return {
    deltaA: Math.round(kA * (sA - eA)),
    deltaB: Math.round(kB * (1 - sA - (1 - eA))),
  }
}

/* -------------------------------------------------------------------------- */
/*                                 排行榜口径                                  */
/* -------------------------------------------------------------------------- */

export const SORT_MODES = [
  { id: 'rating', label: '积分', hint: 'Elo 积分高 → 低（默认）' },
  { id: 'win_rate', label: '胜率', hint: '胜场 ÷ 总场次' },
  { id: 'battles', label: '场次', hint: '上场次数多 → 少' },
]

/** 排行榜排序：主口径降序，场次多者优先，最后按名字稳定排序 */
export function sortLeaderboard(rows, sortBy = 'rating') {
  const scored = rows.map((r) => ({
    ...r,
    score:
      sortBy === 'win_rate' ? (r.winRate ?? 0) : sortBy === 'battles' ? r.battles : r.rating,
  }))
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (b.battles !== a.battles) return b.battles - a.battles
    if (b.wins !== a.wins) return b.wins - a.wins
    return String(a.techniqueName).localeCompare(String(b.techniqueName), 'zh-Hans-CN')
  })
  return scored.map((r, i) => ({ ...r, rank: i + 1 }))
}

/**
 * 把「含更细场景」查出来的多场景行合并成每个技巧一行：
 * 场次/胜负累加，积分按场次加权平均（和 technique_rating_stats 的 overall_rating 同口径）。
 */
export function mergeLeaderboardRows(rows) {
  const byTechnique = new Map()
  for (const row of rows) {
    const cur = byTechnique.get(row.techniqueId)
    if (!cur) {
      byTechnique.set(row.techniqueId, {
        ...row,
        weightedRating: row.rating * row.battles,
      })
      continue
    }
    const prevBattles = cur.battles || 0
    cur.weightedRating = (cur.weightedRating ?? cur.rating * prevBattles) + row.rating * row.battles
    cur.battles = prevBattles + row.battles
    cur.wins += row.wins
    cur.losses += row.losses
    if (String(row.lastBattleAt || '') >= String(cur.lastBattleAt || '')) {
      cur.lastBattleAt = row.lastBattleAt
    }
  }
  return [...byTechnique.values()].map((r) => {
    const battles = r.battles || 0
    return {
      ...r,
      scenarioKey: null, // 合并行不属于单一场景
      rating: battles > 0 ? Math.round(r.weightedRating / battles) : START_RATING,
      winRate: battles > 0 ? r.wins / battles : 0,
      weightedRating: undefined,
    }
  })
}

/** 数据库/接口返回的一行积分榜 → 界面用的驼峰结构 */
export function mapLeaderboardRow(row) {
  return {
    scenarioKey: row.scenario_key,
    techniqueId: row.technique_id,
    techniqueName: row.technique_name,
    techniqueIsActive: row.technique_is_active !== false,
    rating: Number(row.rating) || START_RATING,
    battles: Number(row.battles) || 0,
    wins: Number(row.wins) || 0,
    losses: Number(row.losses) || 0,
    winRate: row.win_rate === null ? 0 : Number(row.win_rate),
    bestRating: Number(row.best_rating) || START_RATING,
    lastBattleAt: row.last_battle_at || null,
  }
}
