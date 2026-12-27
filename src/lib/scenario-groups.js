/**
 * 切换弹窗的动态分组 —— 当前场景 + 相近场景
 * ---------------------------------------------------------------------------
 * 场景是标签组合，新建标签拼出来的场景天然没有历史；但用户往往是从相近场景里
 * 悟出来的技巧，想拿旧场景的高分技巧来 PK。原来只能清筛选 + 全文搜索，而且
 * 没有本场景分数可比。
 *
 * 这里把「切换技巧」弹窗的候选排成动态分组：
 *   组 1：当前场景（属于该场景的技巧）
 *   组 2..n：与该场景标签有重合的其他场景，每个场景一组，等价于一个筛选器
 * 组间按相近度排（重合标签数 → 组内最高分 → 场次 → 场景键），组内按用户选的档位
 * 排（积分 / 最近添加）。组内条目一律带「该场景下」的积分，避免拿外部场景的分数冒充。
 *
 * 归属判据全站统一用 techniqueBelongsToScenario（场景 ⊆ 技巧适用标签），
 * 不用「在该场景打过战」当归属 —— 否则只是被拉去当过对手的技巧也会混进这一组。
 */

import { applicableTagIdsOf, techniqueBelongsToScenario } from './tech-domain.js'
import { START_RATING, normalizeTagIds, scenarioKeyOf } from '../db/normalize.js'

/** `${techniqueId}|${scenarioKey}`，积分行按技巧×场景定位 */
export function ratingKeyOf(techniqueId, scenarioKey) {
  return `${techniqueId}|${scenarioKey}`
}

/**
 * 积分行索引：技巧 id → 该技巧在各场景的积分行。
 * 场景键是排序后标签用 + 连接，正好能反解成标签数组，不用额外查场景表。
 */
export function buildRatingsIndex(rows = []) {
  const index = new Map()
  for (const row of rows) {
    const scenarioKey = String(row?.scenarioKey || '')
    const techniqueId = row?.techniqueId
    if (!scenarioKey || !techniqueId) continue
    const list = index.get(techniqueId) || []
    list.push({
      scenarioKey,
      tagIds: scenarioKey.split('+').filter(Boolean),
      rating: Number.isFinite(row.rating) ? row.rating : START_RATING,
      battles: Number.isFinite(row.battles) ? row.battles : 0,
      wins: Number.isFinite(row.wins) ? row.wins : 0,
      losses: Number.isFinite(row.losses) ? row.losses : 0,
    })
    index.set(techniqueId, list)
  }
  return index
}

/** (技巧, 场景) 双键索引，取某个技巧在某个场景的积分行 */
export function buildPairIndex(ratingIndex) {
  const pairs = new Map()
  for (const [techniqueId, list] of ratingIndex) {
    for (const row of list) pairs.set(ratingKeyOf(techniqueId, row.scenarioKey), row)
  }
  return pairs
}

function emptyRow() {
  return { rating: START_RATING, battles: 0, wins: 0, losses: 0 }
}

/**
 * 生成切换弹窗的分组。
 *
 * @param {object} opts
 * @param {string[]} opts.currentTagIds  当前场景标签
 * @param {Array}    opts.techniques      活跃技巧池
 * @param {Array}    opts.parts           组合技成分
 * @param {Map}      opts.techniquesById  技巧索引
 * @param {Array}    opts.scenarioStats   provider 的场景统计（含 scenario_key / tag_ids / battles）
 * @param {Array}    opts.ratingRows      全量积分行（leaderboardAll）
 * @param {string}   opts.excludeId       对面卡已占用的技巧
 * @param {'rating'|'recent'} opts.sortBy 组内排序档位
 * @param {number|null} opts.limitPerGroup   每组最多几条（null = 不截断）
 * @param {number|null} opts.limitGroups     最多显示几个相近场景组（null = 不截断）
 * @param {boolean}  opts.includeUnassigned  是否补一个「其他技巧」组，收进不属于任何场景的技巧
 *   —— 搜索时要覆盖全库，否则零重合场景/无标签的技巧永远进不了候选池（搜不到）
 * @returns {Array<{ key: string, tagIds: string[], isCurrent: boolean, isOthers?: boolean,
 *   overlapCount: number, overlapTagIds: string[], battles: number, topRating: number,
 *   items: Array<{ technique: object, rating: number, battles: number, wins: number, losses: number }>,
 *   total: number }>}
 */
export function buildScenarioGroups({
  currentTagIds = [],
  techniques = [],
  parts = [],
  techniquesById,
  scenarioStats = [],
  ratingRows = [],
  excludeId = null,
  sortBy = 'rating',
  limitPerGroup = 80,
  limitGroups = 8,
  includeUnassigned = false,
} = {}) {
  const current = normalizeTagIds(currentTagIds)
  const currentSet = new Set(current)
  const currentKey = current.length ? scenarioKeyOf(current) : ''

  const pool = (techniques || []).filter((t) => t && t.is_active !== false && t.id !== excludeId)
  const ratingIndex = buildRatingsIndex(ratingRows)
  const pairIndex = buildPairIndex(ratingIndex)
  const rowOf = (t, key) => pairIndex.get(ratingKeyOf(t.id, key)) || null
  const applicableOf = (t) => applicableTagIdsOf(t, parts, techniquesById)
  const belongsTo = (t, tagIds) => techniqueBelongsToScenario(t, tagIds, parts, techniquesById)

  const withRating = (t, key) => {
    const row = key ? rowOf(t, key) : null
    return { technique: t, ...(row || emptyRow()), hasRow: Boolean(row) }
  }

  // ---------------------------------------------------------------- 组 1：当前场景
  // 无场景标签时退化成「全部技巧」一组，保持老行为（不选场景 = 不限场景）
  // 入组两条通道：① 预计适用场景命中（场景 ⊆ 技巧适用标签）；
  // ② 本场景已有对战记录（该场景有积分行）——哪怕预计适用不匹配也要在，
  //    否则「在本场景打过对、榜上第一」的技巧会在切换弹窗里凭空消失（2026-12-18 用户反馈）。
  const hasRowIn = (t, key) => Boolean(key) && Boolean(rowOf(t, key))
  const currentItems = pool
    .filter((t) => (current.length ? belongsTo(t, current) || hasRowIn(t, currentKey) : true))
    .map((t) => withRating(t, currentKey))

  const groups = [
    {
      key: currentKey,
      tagIds: current,
      isCurrent: true,
      overlapCount: current.length,
      overlapTagIds: current,
      battles: 0,
      topRating: 0,
      items: currentItems,
      total: currentItems.length,
    },
  ]

  // ------------------------------------------------------- 组 2..n：标签有重合的其他场景
  // 场景池 = 已打过的场景（provider 统计）∪ 技巧适用标签拼出来的场景，
  // 后者保证「0 场对战但已有技巧」的场景也能成组，不至于永远看不到。
  const candidates = new Map()
  const addCandidate = (key, tagIds, battles) => {
    const ids = normalizeTagIds(tagIds)
    const scenarioKey = key || (ids.length ? scenarioKeyOf(ids) : '')
    if (!scenarioKey || !ids.length || scenarioKey === currentKey) return
    const prev = candidates.get(scenarioKey)
    if (prev) {
      prev.battles = Math.max(prev.battles, Number.isFinite(battles) ? battles : 0)
      return
    }
    candidates.set(scenarioKey, {
      key: scenarioKey,
      tagIds: ids,
      battles: Number.isFinite(battles) ? battles : 0,
    })
  }

  for (const stat of scenarioStats || []) {
    const ids = normalizeTagIds(stat?.tag_ids?.length ? stat.tag_ids : String(stat?.scenario_key || '').split('+'))
    addCandidate(String(stat?.scenario_key || ''), ids, stat?.battles)
  }
  for (const t of pool) {
    const ids = [...applicableOf(t)].filter(Boolean)
    addCandidate('', ids, 0)
  }

  const currentIds = new Set(currentItems.map((it) => it.technique.id))
  const neighbors = []
  for (const cand of candidates.values()) {
    const overlapTagIds = cand.tagIds.filter((id) => currentSet.has(id))
    if (!overlapTagIds.length) continue

    const items = pool
      .filter((t) => !currentIds.has(t.id))
      .filter((t) => belongsTo(t, cand.tagIds) || hasRowIn(t, cand.key))
      .map((t) => withRating(t, cand.key))
    if (!items.length) continue

    neighbors.push({
      key: cand.key,
      tagIds: cand.tagIds,
      isCurrent: false,
      overlapCount: overlapTagIds.length,
      overlapTagIds,
      battles: cand.battles,
      topRating: Math.max(...items.map((it) => it.rating)),
      items,
      total: items.length,
    })
  }

  // 组间排序：越相近越靠前；重合数打平时才看组内最高分与场次
  neighbors.sort(
    (a, b) =>
      b.overlapCount - a.overlapCount ||
      b.topRating - a.topRating ||
      b.battles - a.battles ||
      a.key.localeCompare(b.key),
  )

  // -------------------------------------------------------------------- 组内排序
  const byName = (x, y) => x.technique.name.localeCompare(y.technique.name, 'zh-Hans-CN')
  const sortItems = (items) => {
    const list = items.slice()
    if (sortBy === 'recent') {
      list.sort(
        (x, y) =>
          String(y.technique.created_at || '').localeCompare(String(x.technique.created_at || '')) ||
          byName(x, y),
      )
    } else {
      list.sort((x, y) => y.rating - x.rating || y.battles - x.battles || byName(x, y))
    }
    return list
  }

  const shownNeighbors = limitGroups == null ? neighbors : neighbors.slice(0, limitGroups)

  /**
   * 「其他技巧」组：不属于当前场景、也不属于任何相近场景的技巧
   * （零重合场景里的技巧、没打标签的技巧）。
   * 只在调用方要求覆盖全库时补上（切换弹窗搜索时），无搜索时保持原有分组。
   */
  const unassigned = []
  if (includeUnassigned) {
    const assigned = new Set(currentIds)
    for (const g of neighbors) {
      for (const it of g.items) assigned.add(it.technique.id)
    }
    for (const t of pool) {
      if (!assigned.has(t.id)) unassigned.push(withRating(t, ''))
    }
  }
  const others = unassigned.length
    ? [
        {
          key: '__others__',
          tagIds: [],
          isCurrent: false,
          isOthers: true,
          overlapCount: 0,
          overlapTagIds: [],
          battles: 0,
          topRating: Math.max(...unassigned.map((it) => it.rating)),
          items: unassigned,
          total: unassigned.length,
        },
      ]
    : []

  return [groups[0], ...shownNeighbors, ...others].map((g) => ({
    ...g,
    items: limitPerGroup == null ? sortItems(g.items) : sortItems(g.items).slice(0, limitPerGroup),
    total: g.items.length,
  }))
}
