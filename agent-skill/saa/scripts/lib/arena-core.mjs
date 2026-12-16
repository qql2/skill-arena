/**
 * arena-core — CLI 侧的算法内核（无任何依赖，可随 skill 目录独立分发）
 * ---------------------------------------------------------------------------
 * 与网页端逐函数等价的两个源文件：
 *   · src/db/normalize.js      —— 场景键 / 维度打分 / 组合避让概率 / Elo / 排行榜口径
 *   · src/lib/tech-domain.js   —— 技巧归属场景（组合技递归展开）
 *   · src/views/ArenaView.jsx  —— pickTwo（排序 + 轮转 + 软避让），本文件是其纯函数移植
 *
 * 为什么不直接 import 前端那两个文件：skill 目录要能被复制进任意 agent 工作区，
 * 那时仓库的 src/ 不在旁边。为防"两套口径"再次分叉，`npm run check-agent`
 * 会用随机夹具对比本文件与 src/ 的真实实现，不一致即报错。
 *
 * 规矩：本文件只放纯函数，不做 IO。改这里必须同步跑 check-agent。
 */

export const START_RATING = 1500
export const BATTLE_RESULT = { a: 'a', b: 'b' }

/* -------------------------------------------------------------------------- */
/*                              场景键与组合键                                 */
/* -------------------------------------------------------------------------- */

export function normalizeTagIds(tagIds) {
  return [...new Set((tagIds || []).filter(Boolean))].sort()
}

export function scenarioKeyOf(tagIds) {
  return normalizeTagIds(tagIds).join('+')
}

/** 一对技巧的稳定标识（A/B 顺序无关，与 SQL 的 check (a_id < b_id) 同序） */
export function pairKeyOf(aId, bId) {
  if (!aId || !bId) return ''
  return aId < bId ? `${aId}|${bId}` : `${bId}|${aId}`
}

/* -------------------------------------------------------------------------- */
/*                              组合避让（软降权）                              */
/* -------------------------------------------------------------------------- */

/** 保留概率 1/(1+N)：跳过概率 N/(N+1)。次数越多越难抽到，但永不硬封 */
export function pairAvoidKeepProb(count) {
  return 1 / (1 + (Number(count) || 0))
}

/* -------------------------------------------------------------------------- */
/*                            维度化匹配度（排序键）                            */
/* -------------------------------------------------------------------------- */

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
      if (expIds.has(id)) {
        hit = true
        break
      }
    }
    if (!hit) continue
    hits += 1
    values += expIds.size
  }
  return { hits, values }
}

/** 主键 = 命中维度数 × 1000；次键 = -命中维度上的取值总数（同维数下更专注者优先） */
export function dimScore(t, selectedTags, tagsById) {
  const { hits, values } = dimHitStats(t, selectedTags, tagsById)
  return hits * 1000 - values
}

/** 记录的标签是否包含目标场景的全部标签（「含更细场景」用） */
export function containsAllTags(recordTagIds, wantedTagIds) {
  const set = new Set(recordTagIds || [])
  return (wantedTagIds || []).every((t) => set.has(t))
}

/* -------------------------------------------------------------------------- */
/*                          技巧归属场景（组合技展开）                          */
/* -------------------------------------------------------------------------- */

/** 组合追根溯源：递归展开到叶子技巧（visited 防环） */
export function expandToLeaves(parentId, parts, techniquesById, visited = new Set()) {
  if (visited.has(parentId)) return []
  visited.add(parentId)
  const childIds = (parts || []).filter((p) => p.parent_id === parentId).map((p) => p.child_id)
  const leaves = []
  for (const cid of childIds) {
    const child = techniquesById?.get(cid)
    const grandKids = (parts || []).filter((p) => p.parent_id === cid)
    if (grandKids.length > 0 && child) {
      leaves.push(...expandToLeaves(cid, parts, techniquesById, visited))
    } else if (child) {
      leaves.push(cid)
    }
  }
  return [...new Set(leaves)]
}

/** 适用标签 = 自身 expected_tags ∪ 组合成分（递归到叶子）的 expected_tags */
export function applicableTagIdsOf(technique, parts, techniquesById) {
  const out = new Set(technique?.expected_tags || [])
  if (!parts?.length || !techniquesById) return out
  for (const leafId of expandToLeaves(technique.id, parts, techniquesById)) {
    const leaf = techniquesById.get(leafId)
    for (const id of leaf?.expected_tags || []) out.add(id)
  }
  return out
}

/** 「技巧是否属于该场景」全站唯一判据：场景 ⊆ 适用标签 */
export function techniqueBelongsToScenario(technique, scenarioTagIds, parts, techniquesById) {
  const wanted = (scenarioTagIds || []).filter(Boolean)
  if (!wanted.length) return false
  const applicable = applicableTagIdsOf(technique, parts, techniquesById)
  return wanted.every((id) => applicable.has(id))
}

/* -------------------------------------------------------------------------- */
/*                                  Elo 积分                                   */
/* -------------------------------------------------------------------------- */

/** 与 db/schema.sql 的 arena_k_factor() 一致：<10 场 48，<30 场 32，≥30 场 20 */
export function kFactor(completedBattles) {
  const n = Number(completedBattles) || 0
  if (n < 10) return 48
  if (n < 30) return 32
  return 20
}

export function expectedScore(myRating, opponentRating) {
  return 1 / (1 + Math.pow(10, (opponentRating - myRating) / 400))
}

/** 一场对战双方的积分变化（仅预览；真实积分由数据库触发器重放） */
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
/*                                排行榜口径                                   */
/* -------------------------------------------------------------------------- */

export const SORT_MODES = ['rating', 'win_rate', 'battles']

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

/** 多场景行合并成每技巧一行：场次/胜负累加，积分按场次加权平均 */
export function mergeLeaderboardRows(rows) {
  const byTechnique = new Map()
  for (const row of rows) {
    const cur = byTechnique.get(row.techniqueId)
    if (!cur) {
      byTechnique.set(row.techniqueId, { ...row, weightedRating: row.rating * row.battles })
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
      scenarioKey: null,
      rating: battles > 0 ? Math.round(r.weightedRating / battles) : START_RATING,
      winRate: battles > 0 ? r.wins / battles : 0,
      weightedRating: undefined,
    }
  })
}

/** 数据库行（snake_case）→ 界面/CLI 共用结构（camelCase） */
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

/* -------------------------------------------------------------------------- */
/*                              抽签（pickTwo）                                */
/* -------------------------------------------------------------------------- */

/**
 * ArenaView.pickTwo 的纯函数移植 —— 与网页端**同一条规则**：
 *   1. 排序：匹配度（dimScore）降序 → 档位次键（高分=该场景积分 / 最近=创建时间）→ 名字
 *   2. 轮转：从 offset 指针处顺延取相邻两条（offset 由状态文件/ArenaView 的 offsetRef 提供）
 *   3. 软避让：这一对在该场景被判「比不出/都不行」N 次 → 以 1/(1+N) 概率放行，否则顺延
 *      最多试 3 对；刚点过的那一对（skipPair）本次必须换掉；池里只有两条时避让必须放行
 *
 * 与网页端唯一的差别：web 端 offset 存在内存 ref、随机数用 Math.random；
 * CLI 把两者都做成入参，便于复现与测试。
 */
export const MAX_AVOID_TRIES = 3

export function pickTwo(candidates, ctx) {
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
  } = ctx || {}
  const last = lastPair
  const sameAsLast = (a, b) =>
    last && ((last.a === a.id && last.b === b.id) || (last.a === b.id && last.b === a.id))
  const isSkipPair = (a, b) =>
    Boolean(skipPair) &&
    ((skipPair[0] === a.id && skipPair[1] === b.id) || (skipPair[0] === b.id && skipPair[1] === a.id))
  const countOf = (a, b) => (avoidCount ? avoidCount(a.id, b.id) : 0)

  const dimOf = (t) => dimScore(t, selectedTags, tagsById)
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

/**
 * 候选池三级回退 —— ArenaView.drawPair 的移植。
 * 入参：
 *   activePool      活跃技巧（is_active !== false）
 *   excludedIds     Set，本场景历史「都不适用」的技巧（2026-11-26 前的双败数据）
 *   ratedIds        Set，本场景榜上有名的技巧
 *   mode            'high' | 'recent'
 *   parts / techniquesById  组合技展开用
 * 返回 { pool, poolSource }
 */
export function buildPool({
  activePool,
  selectedTags,
  excludedIds,
  ratedIds,
  mode = 'high',
  parts = [],
  techniquesById = null,
}) {
  const coversAll = (t) => techniqueBelongsToScenario(t, selectedTags, parts, techniquesById)
  let baseActive = activePool
  if (excludedIds?.size) {
    const filtered = activePool.filter((t) => !excludedIds.has(t.id))
    if (filtered.length >= 2) baseActive = filtered
  }
  const preferred = baseActive.filter(coversAll)
  const rated = baseActive.filter((t) => ratedIds?.has(t.id))
  const union = () => [...new Map([...preferred, ...rated].map((t) => [t.id, t])).values()]

  let pool = mode === 'high' ? union() : preferred
  let source = '预计适用场景'
  if (pool.length < 2) {
    pool = union()
    source = '该场景打过对'
  }
  if (pool.length < 2) {
    pool = baseActive
    source = '全部活跃技巧'
  }
  return { pool, poolSource: source }
}
