/**
 * local provider —— 浏览器本地存储（localStorage）降级 / 离线模式
 * ---------------------------------------------------------------------------
 * 作用：
 *   1. 没配数据库时也能立刻打开就用（存这台设备的浏览器里）；
 *   2. 出门在球馆没网时照样能记对战，回来导出 JSON 再导入数据库；
 *   3. 前端不依赖任何后端也能跑起来，方便验证界面。
 *
 * 数据结构与 PostgREST 返回的行完全一致（snake_case），
 * 所以「本地导出 → 数据库导入」是同一份 JSON，不需要转换。
 *
 * 这里刻意复刻了 db/schema.sql 里的规则（标签去重排序、场景键、
 * Elo 重放、有对战不许删技巧、同名技巧唯一），保证两种模式行为一致。
 */

import { BUILTIN_TAGS } from '../../lib/presets.js'
import { DbError } from '../errors.js'
import { containsAllTags, mapLeaderboardRow, normalizeTagIds, START_RATING } from '../normalize.js'

const STORAGE_KEY = 'ttarena.local.v1'
const TABLES = ['tags', 'techniques', 'technique_parts', 'battles', 'excluded_combos', 'pair_flags', 'review_cards', 'review_logs']

function emptyState() {
  return {
    tags: [], techniques: [], technique_parts: [], battles: [],
    excluded_combos: [], pair_flags: [], review_cards: [], review_logs: [],
  }
}

function uuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return seedIfEmpty(emptyState())
    const parsed = JSON.parse(raw)
    const state = { ...emptyState(), ...parsed }
    for (const t of TABLES) if (!Array.isArray(state[t])) state[t] = []
    return state
  } catch {
    return emptyState()
  }
}

// ---------------------------------------------------------------------------
// 首次打开时的预置标签来自 lib/presets.js（为空则不自带任何标签，从零开始建）
// ---------------------------------------------------------------------------
function seedIfEmpty(state) {
  if (!state.tags.length) {
    state.tags = BUILTIN_TAGS.map(([id, label, grp, sort_order, aliases]) => ({
      id,
      label,
      grp,
      aliases: aliases || [],
      sort_order,
      created_at: new Date().toISOString(),
    }))
  }
  save(state)
  return state
}

function save(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch (err) {
    throw new DbError('浏览器本地存储写入失败（可能空间满了或处于隐私模式）', { cause: err })
  }
}

const clone = (v) => JSON.parse(JSON.stringify(v))
const nowIso = () => new Date().toISOString()

/** 别名规范化：去首尾空白、去空值、去重（保持用户输入顺序；与 DB 侧只存数组的约定一致） */
function normalizeAliases(list) {
  const out = []
  for (const raw of list || []) {
    const v = String(raw || '').trim()
    if (v && !out.includes(v)) out.push(v)
  }
  return out
}
const today = () => new Date().toISOString().slice(0, 10)

// ---------------------------------------------------------------------------
// Elo（与 schema.sql 的 arena_recompute_scenario 逐行对应）
// ---------------------------------------------------------------------------

/** K 因子：按该技巧在该场景已完成的场次数 */
function kFactor(completedBattles) {
  if (completedBattles < 10) return 48
  if (completedBattles < 30) return 32
  return 20
}

/**
 * 把一个场景的全部对战按时间顺序重放一遍，得到该场景的积分榜。
 * 返回 Map<techniqueId, {rating, battles, wins, losses, best_rating, last_battle_at}>
 */
function replayScenario(battles) {
  const table = new Map()
  const fresh = () => ({
    rating: START_RATING,
    battles: 0,
    wins: 0,
    losses: 0,
    best_rating: START_RATING,
    last_battle_at: null,
  })
  const slotOf = (id) => {
    let s = table.get(id)
    if (!s) {
      s = fresh()
      table.set(id, s)
    }
    return s
  }

  for (const b of battles) {
    const A = slotOf(b.a_id)
    const B = slotOf(b.b_id)
    const kA = kFactor(A.battles)
    const kB = kFactor(B.battles)
    const expectedA = 1 / (1 + Math.pow(10, (B.rating - A.rating) / 400))
    const scoreA = b.result === 'a' ? 1 : 0

    A.rating = Math.round(A.rating + kA * (scoreA - expectedA))
    B.rating = Math.round(B.rating + kB * (1 - scoreA - (1 - expectedA)))

    A.battles += 1
    B.battles += 1
    if (scoreA === 1) {
      A.wins += 1
      B.losses += 1
    } else {
      A.losses += 1
      B.wins += 1
    }
    A.best_rating = Math.max(A.best_rating, A.rating)
    B.best_rating = Math.max(B.best_rating, B.rating)
    A.last_battle_at = b.created_at
    B.last_battle_at = b.created_at
  }
  return table
}

/** 本地模式只有一个知识库：多域切换是数据库模式的特性 */
const LOCAL_DOMAIN_ID = 'local'

export function createLocalProvider() {
  const state = load()

  function requireTagIds(tagIds) {
    const normalized = normalizeTagIds(tagIds)
    if (!normalized.length) throw new DbError('场景至少要有一个标签', { code: '23514' })
    const missing = normalized.filter((id) => !state.tags.some((t) => t.id === id))
    if (missing.length) throw new DbError(`标签不存在：${missing.join('、')}`, { code: '23503' })
    return normalized
  }

  function techniqueById(id) {
    return state.techniques.find((t) => t.id === id)
  }

  /** expected_tags 可以为空（不像场景那样至少一个），非空时校验标签存在 */
  function normalizeExpectedTags(tagIds) {
    const normalized = normalizeTagIds(tagIds)
    const missing = normalized.filter((id) => !state.tags.some((t) => t.id === id))
    if (missing.length) throw new DbError(`标签不存在：${missing.join('、')}`, { code: '23503' })
    return normalized
  }

  /** 按重放顺序排对战（与 SQL 的 order by occurred_on, created_at, id 一致） */
  function sortedBattles(scenarioKey) {
    return state.battles
      .filter((b) => !scenarioKey || b.scenario_key === scenarioKey)
      .sort(
        (a, b) =>
          String(a.occurred_on).localeCompare(String(b.occurred_on)) ||
          String(a.created_at).localeCompare(String(b.created_at)) ||
          String(a.id).localeCompare(String(b.id)),
      )
  }

  /** 只读快照：积分榜原始行，和 SQL 视图 leaderboard 一一对应 */
  function statRows({ scenarioKey, containsTags } = {}) {
    const rows = []
    const groups = new Map()
    for (const b of sortedBattles()) {
      if (scenarioKey && b.scenario_key !== scenarioKey) continue
      if (containsTags?.length && !containsAllTags(b.tag_ids, containsTags)) continue
      groups.set(b.scenario_key, b.tag_ids) // 场景键 → 标签
    }
    for (const [key] of groups) {
      const table = replayScenario(sortedBattles(key))
      for (const [techniqueId, s] of table) {
        const t = techniqueById(techniqueId)
        rows.push(
          mapLeaderboardRow({
            scenario_key: key,
            technique_id: techniqueId,
            technique_name: t ? t.name : '（技巧已删除）',
            technique_is_active: t ? t.is_active !== false : false,
            rating: s.rating,
            battles: s.battles,
            wins: s.wins,
            losses: s.losses,
            win_rate: s.battles ? s.wins / s.battles : 0,
            best_rating: s.best_rating,
            last_battle_at: s.last_battle_at,
          }),
        )
      }
    }
    return rows
  }

  function scenarioStats() {
    const groups = new Map()
    for (const b of state.battles) {
      let g = groups.get(b.scenario_key)
      if (!g) {
        g = {
          scenario_key: b.scenario_key,
          tag_ids: b.tag_ids,
          battles: 0,
          techniqueIds: new Set(),
          first_battle_on: b.occurred_on,
          last_battle_on: b.occurred_on,
        }
        groups.set(b.scenario_key, g)
      }
      g.battles += 1
      g.techniqueIds.add(b.a_id)
      g.techniqueIds.add(b.b_id)
      if (b.occurred_on < g.first_battle_on) g.first_battle_on = b.occurred_on
      if (b.occurred_on > g.last_battle_on) g.last_battle_on = b.occurred_on
    }
    return [...groups.values()].map((g) => ({
      scenario_key: g.scenario_key,
      tag_ids: g.tag_ids,
      battles: g.battles,
      technique_count: g.techniqueIds.size,
      first_battle_on: g.first_battle_on,
      last_battle_on: g.last_battle_on,
    }))
  }

  /** 技巧总览：与 SQL 视图 technique_rating_stats 一一对应 */
  function techniqueStats() {
    const byTechnique = new Map(
      state.techniques.map((t) => [
        t.id,
        {
          technique_id: t.id,
          technique_name: t.name,
          technique_is_active: t.is_active !== false,
          battles: 0,
          wins: 0,
          losses: 0,
          weighted_rating: 0,
          best_scenario_rating: null,
          scenario_count: 0,
        },
      ]),
    )
    const scenarios = [...new Set(state.battles.map((b) => b.scenario_key))]
    for (const key of scenarios) {
      const table = replayScenario(sortedBattles(key))
      for (const [techniqueId, s] of table) {
        const g = byTechnique.get(techniqueId)
        if (!g) continue
        g.battles += s.battles
        g.wins += s.wins
        g.losses += s.losses
        g.weighted_rating += s.rating * s.battles
        g.best_scenario_rating =
          g.best_scenario_rating === null ? s.rating : Math.max(g.best_scenario_rating, s.rating)
        g.scenario_count += 1
      }
    }
    return [...byTechnique.values()].map((g) => ({
      ...g,
      win_rate: g.battles ? g.wins / g.battles : 0,
      overall_rating: g.battles ? Math.round(g.weighted_rating / g.battles) : START_RATING,
      weighted_rating: undefined,
    }))
  }

  return {
    name: 'local',
    mode: 'local',
    base: 'localStorage',

    /** 本地模式没有对象存储：图片只能留在这台设备上（界面会照实说明） */
    supportsImages: false,

    async ping() {
      return true
    },

    // -------------------------------------------------------------- 知识库
    /**
     * 本地模式只有一个固定知识库。
     * 必须实现：store 的启动流程是「先解析域 → 再拉基础数据」，domains 为 null 时
     * 基础数据永远不加载（2026-11-26 修：此前 local 模式打开就是空白 + 标签加载中）。
     */
    async listDomains() {
      return [
        {
          id: LOCAL_DOMAIN_ID,
          name: '本地知识库',
          emoji: '🏆',
          description: '数据存在这台设备的浏览器里',
          sortOrder: 1,
          isActive: true,
          techniqueCount: state.techniques.length,
          battleCount: state.battles.length,
          tagCount: state.tags.length,
          lastBattleAt: null,
        },
      ]
    },
    async createDomain() {
      throw new DbError('本地模式只有一个知识库，不支持新建（连上数据库后可用多知识库）', { code: '23514' })
    },
    async updateDomain(id, patch) {
      if (id !== LOCAL_DOMAIN_ID) throw new DbError('知识库不存在', { code: 'PGRST116' })
      if (patch?.isActive === false) {
        throw new DbError('本地知识库不能归档（连上数据库后可用）', { code: '23514' })
      }
      return { id: LOCAL_DOMAIN_ID, name: patch?.name || '本地知识库', emoji: patch?.emoji || '🏆' }
    },

    // ------------------------------------------------------------------ 标签
    async listTags() {
      return clone(
        [...state.tags].sort(
          (a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label, 'zh-Hans-CN'),
        ),
      )
    },
    async createTag(tag) {
      if (!/^[a-z0-9_]+$/.test(tag.id || '')) {
        throw new DbError('标签 id 只能用英文小写字母、数字和下划线', { code: '23514' })
      }
      if (state.tags.some((t) => t.id === tag.id)) {
        throw new DbError(`标签 id 「${tag.id}」已存在`, { code: '23505' })
      }
      if (state.tags.some((t) => t.label === tag.label)) {
        throw new DbError(`标签「${tag.label}」已存在`, { code: '23505' })
      }
      const row = {
        id: tag.id,
        label: tag.label,
        grp: tag.grp || '其他',
        aliases: normalizeAliases(tag.aliases),
        sort_order: tag.sortOrder ?? 100,
        created_at: nowIso(),
      }
      state.tags.push(row)
      save(state)
      return clone(row)
    },
    async updateTag(id, patch) {
      const row = state.tags.find((t) => t.id === id)
      if (!row) throw new DbError('标签不存在', { code: 'PGRST116' })
      if (patch.label !== undefined) row.label = patch.label
      if (patch.grp !== undefined) row.grp = patch.grp
      if (patch.aliases !== undefined) row.aliases = normalizeAliases(patch.aliases)
      if (patch.sortOrder !== undefined) row.sort_order = patch.sortOrder
      save(state)
      return clone(row)
    },
    async removeTag(id) {
      const used = state.battles.some((b) => (b.tag_ids || []).includes(id))
      if (used) throw new DbError('这个标签已被对战记录用到', { code: '23503' })
      state.tags = state.tags.filter((t) => t.id !== id)
      save(state)
    },

    // ------------------------------------------------------------------ 技巧
    async listTechniques() {
      return clone(
        [...state.techniques].sort(
          (a, b) =>
            Number(b.is_active !== false) - Number(a.is_active !== false) ||
            String(b.created_at).localeCompare(String(a.created_at)),
        ),
      )
    },
    async listTechniqueStats() {
      return clone(techniqueStats())
    },
    async createTechnique({ name, detail, source, problem, expectedTags, imageUrl }) {
      const trimmed = String(name || '').trim()
      if (!trimmed) throw new DbError('技巧名称不能为空', { code: '23514' })
      if (state.techniques.some((t) => t.name.trim().toLowerCase() === trimmed.toLowerCase())) {
        throw new DbError('已经有同名技巧了', { code: '23505' })
      }
      const row = {
        id: uuid(),
        name: trimmed,
        detail: detail || null,
        source: source || null,
        problem: problem || null,
        image_url: imageUrl || null,
        expected_tags: normalizeExpectedTags(expectedTags),
        is_active: true,
        created_at: nowIso(),
        updated_at: nowIso(),
      }
      state.techniques.push(row)
      save(state)
      return clone(row)
    },
    async updateTechnique(id, patch) {
      const row = techniqueById(id)
      if (!row) throw new DbError('技巧不存在', { code: 'PGRST116' })
      if (patch.name !== undefined) {
        const trimmed = String(patch.name).trim()
        if (!trimmed) throw new DbError('技巧名称不能为空', { code: '23514' })
        if (
          state.techniques.some(
            (t) => t.id !== id && t.name.trim().toLowerCase() === trimmed.toLowerCase(),
          )
        ) {
          throw new DbError('已经有同名技巧了', { code: '23505' })
        }
        row.name = trimmed
      }
      if (patch.detail !== undefined) row.detail = patch.detail
      if (patch.source !== undefined) row.source = patch.source
      if (patch.problem !== undefined) row.problem = patch.problem
      if (patch.expectedTags !== undefined) row.expected_tags = normalizeExpectedTags(patch.expectedTags)
      if (patch.imageUrl !== undefined) row.image_url = patch.imageUrl || null
      if (patch.isActive !== undefined) row.is_active = patch.isActive
      row.updated_at = nowIso()
      save(state)
      return clone(row)
    },
    async listParts() {
      return state.technique_parts.map((x) => ({ ...x }))
    },
    async setParts(parentId, children) {
      const childrenIds = [...new Set(children || [])]
      if (childrenIds.includes(parentId)) throw new DbError('技巧不能是自己的子技巧')
      const byParent = new Map()
      for (const x of state.technique_parts) {
        if (!byParent.has(x.parent_id)) byParent.set(x.parent_id, [])
        byParent.get(x.parent_id).push(x.child_id)
      }
      const reaches = (start, target) => {
        const seen = new Set()
        const stack = [start]
        while (stack.length) {
          const cur = stack.pop()
          for (const nxt of byParent.get(cur) || []) {
            if (nxt === target) return true
            if (!seen.has(nxt)) { seen.add(nxt); stack.push(nxt) }
          }
        }
        return false
      }
      for (const c of childrenIds) {
        if (reaches(c, parentId)) throw new DbError(`技巧组合出现循环：${c} 已经（间接）包含父技巧`)
      }
      const others = state.technique_parts.filter((x) => x.parent_id !== parentId)
      state.technique_parts = [...others, ...childrenIds.map((c) => ({ parent_id: parentId, child_id: c }))]
      save(state)
    },
    async removeTechnique(id) {
      const used = state.battles.filter((b) => b.a_id === id || b.b_id === id).length
      if (used > 0) {
        throw new DbError(`这条技巧还参加过 ${used} 场对战，先归档吧`, { code: '23503' })
      }
      state.techniques = state.techniques.filter((t) => t.id !== id)
      // 技巧没了，涉及它的避让计数一并清掉（DB 侧是 on delete cascade）
      state.pair_flags = state.pair_flags.filter((f) => f.a_id !== id && f.b_id !== id)
      state.technique_parts = state.technique_parts.filter((x) => x.parent_id !== id && x.child_id !== id)
      save(state)
    },

    // ---------------------------------------------------------------- 对战
    async listBattles({
      techniqueId,
      opponentId,
      scenarioKey,
      containsTags,
      occurredFrom,
      occurredTo,
      limit,
      offset,
    } = {}) {
      const wanted = techniqueId
      const opponent = opponentId
      let rows = [...state.battles]
      if (wanted || opponent) {
        rows = rows.filter((b) => {
          const pair = [b.a_id, b.b_id]
          if (wanted && !pair.includes(wanted)) return false
          if (opponent && !pair.includes(opponent)) return false
          return true
        })
      }
      if (scenarioKey) rows = rows.filter((b) => b.scenario_key === scenarioKey)
      if (containsTags?.length) rows = rows.filter((b) => containsAllTags(b.tag_ids, containsTags))
      if (occurredFrom) rows = rows.filter((b) => b.occurred_on >= occurredFrom)
      if (occurredTo) rows = rows.filter((b) => b.occurred_on <= occurredTo)
      rows.sort(
        (a, b) =>
          String(b.occurred_on).localeCompare(String(a.occurred_on)) ||
          String(b.created_at).localeCompare(String(a.created_at)),
      )
      const start = offset || 0
      const end = limit ? start + limit : undefined
      return clone(rows.slice(start, end)).map((b) => ({
        ...b,
        a: techniqueById(b.a_id) ? { id: b.a_id, name: techniqueById(b.a_id).name } : null,
        b: techniqueById(b.b_id) ? { id: b.b_id, name: techniqueById(b.b_id).name } : null,
      }))
    },
    async createBattle(payload) {
      if (!['a', 'b'].includes(payload.result)) {
        throw new DbError('结果只能是 a 或 b', { code: '23514' })
      }
      if (!techniqueById(payload.techniqueAId)) throw new DbError('技巧 A 不存在', { code: '23503' })
      if (!techniqueById(payload.techniqueBId)) throw new DbError('技巧 B 不存在', { code: '23503' })
      if (payload.techniqueAId === payload.techniqueBId) {
        throw new DbError('两条技巧不能相同', { code: '23514' })
      }
      const tagIds = requireTagIds(payload.tagIds)
      const row = {
        id: payload.id || uuid(),
        a_id: payload.techniqueAId,
        b_id: payload.techniqueBId,
        tag_ids: tagIds,
        scenario_key: tagIds.join('+'),
        result: payload.result,
        occurred_on: payload.occurredOn || today(),
        note: payload.note || null,
        created_at: nowIso(),
        updated_at: nowIso(),
      }
      state.battles.push(row)
      // 判出胜负 = 这对已经能比较 → 清掉避让计数（与 schema.sql 的 pair_flags_clear_trg 一致）
      const [lo, hi] = row.a_id < row.b_id ? [row.a_id, row.b_id] : [row.b_id, row.a_id]
      state.pair_flags = state.pair_flags.filter(
        (f) => !(f.a_id === lo && f.b_id === hi && f.scenario_key === row.scenario_key),
      )
      save(state)
      return clone(row)
    },
    async updateBattle(id, patch) {
      const row = state.battles.find((b) => b.id === id)
      if (!row) throw new DbError('对战不存在', { code: 'PGRST116' })
      if (patch.tagIds !== undefined) {
        const tagIds = requireTagIds(patch.tagIds)
        row.tag_ids = tagIds
        row.scenario_key = tagIds.join('+')
      }
      if (patch.result !== undefined) {
        if (!['a', 'b'].includes(patch.result)) {
          throw new DbError('结果只能是 a 或 b', { code: '23514' })
        }
        row.result = patch.result
      }
      if (patch.occurredOn !== undefined) row.occurred_on = patch.occurredOn
      if (patch.note !== undefined) row.note = patch.note
      row.updated_at = nowIso()
      save(state)
      return clone(row)
    },
    async removeBattle(id) {
      state.battles = state.battles.filter((b) => b.id !== id)
      save(state)
    },

    // ---------------------------------------------------------------- 统计
    async listScenarioStats() {
      return clone(
        scenarioStats().sort(
          (a, b) =>
            String(b.last_battle_on).localeCompare(String(a.last_battle_on)) || b.battles - a.battles,
        ),
      )
    },
    /** 技巧×场景（打过即存在积分，从对战重放推导）——与 postgrest 的 ratings 口径对齐，含场次/胜负 */
    async listRatingScenarios() {
      const pairs = new Map()
      for (const b of sortedBattles()) {
        for (const tid of [b.a_id, b.b_id]) {
          if (!tid) continue
          const k = `${tid}|${b.scenario_key}`
          let cur = pairs.get(k)
          if (!cur) {
            cur = { techniqueId: tid, scenarioKey: b.scenario_key, battles: 0, wins: 0, losses: 0 }
            pairs.set(k, cur)
          }
          cur.battles += 1
          if (b.result === (tid === b.a_id ? 'a' : 'b')) cur.wins += 1
          else cur.losses += 1
        }
      }
      return clone([...pairs.values()])
    },
    async listTagUsage() {
      return clone(
        state.tags.map((t) => ({
          id: t.id,
          label: t.label,
          usage_count: state.battles.filter((b) => (b.tag_ids || []).includes(t.id)).length,
        })),
      )
    },
    async listStatRows(opts = {}) {
      return clone(statRows(opts))
    },
    /** 本域全部积分行（记忆卡用，与 postgrest 口径一致） */
    async listLeaderboardAll() {
      return clone(statRows())
    },

    // ------------------------------------------------------------ 双败排除
    /** 全量拉排除组合（与 PostgREST provider 返回结构一致：驼峰） */
    async listExcludedCombos() {
      return clone(
        [...state.excluded_combos]
          .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
          .map((r) => ({
            techniqueId: r.technique_id,
            scenarioKey: r.scenario_key,
            createdAt: r.created_at || null,
          })),
      )
    },
    /** 双败「都不适用」：一次排除两条；重复点幂等（主键相同直接跳过） */
    async addExcludedCombos(techniqueIds, scenarioKey) {
      const keyOf = (id) => `${id}:${scenarioKey}`
      const existing = new Set(state.excluded_combos.map((r) => `${r.technique_id}:${r.scenario_key}`))
      const added = []
      for (const id of techniqueIds || []) {
        if (!id || existing.has(keyOf(id))) continue
        const row = { technique_id: id, scenario_key: scenarioKey, created_at: nowIso() }
        state.excluded_combos.push(row)
        added.push(row)
      }
      save(state)
      return clone(added)
    },
    /** 恢复单条：从该场景的排除名单里移除一个技巧 */
    async removeExcludedCombo(techniqueId, scenarioKey) {
      state.excluded_combos = state.excluded_combos.filter(
        (r) => !(r.technique_id === techniqueId && r.scenario_key === scenarioKey),
      )
      save(state)
    },

    // ------------------------------------------------------------ 组合避让
    /** 全量拉避让计数（次数从多到少；界面按场景取用） */
    async listPairFlags() {
      return clone(
        [...state.pair_flags]
          .sort((a, b) => (b.skip_count || 0) - (a.skip_count || 0))
          .map((r) => ({
            aId: r.a_id,
            bId: r.b_id,
            scenarioKey: r.scenario_key,
            skipCount: r.skip_count || 0,
            lastSkipAt: r.last_skip_at || null,
          })),
      )
    },
    /** 计数 +1，返回新次数（A/B 顺序无关） */
    async bumpPairFlag(aId, bId, scenarioKey) {
      if (!techniqueById(aId)) throw new DbError('技巧不存在', { code: '23503' })
      if (!techniqueById(bId)) throw new DbError('技巧不存在', { code: '23503' })
      if (aId === bId) throw new DbError('组合避让需要两个不同的技巧', { code: '23514' })
      if (!scenarioKey) throw new DbError('组合避让必须指定场景', { code: '23514' })
      const [lo, hi] = aId < bId ? [aId, bId] : [bId, aId]
      const row = state.pair_flags.find(
        (r) => r.a_id === lo && r.b_id === hi && r.scenario_key === scenarioKey,
      )
      if (row) {
        row.skip_count += 1
        row.last_skip_at = nowIso()
        save(state)
        return row.skip_count
      }
      state.pair_flags.push({
        a_id: lo,
        b_id: hi,
        scenario_key: scenarioKey,
        skip_count: 1,
        last_skip_at: nowIso(),
      })
      save(state)
      return 1
    },
    /** 清除某一对的避让计数（恢复抽取） */
    async removePairFlag(aId, bId, scenarioKey) {
      const [lo, hi] = aId < bId ? [aId, bId] : [bId, aId]
      state.pair_flags = state.pair_flags.filter(
        (r) => !(r.a_id === lo && r.b_id === hi && r.scenario_key === scenarioKey),
      )
      save(state)
    },

    // -------------------------------------------------------------- 站内复习
    /** 与 PostgREST 的 review_cards 行结构一致（snake_case），便于导出/迁移 */
    async listReviewCards() {
      return clone(
        state.review_cards
          .filter((r) => r.domain_id === LOCAL_DOMAIN_ID)
          .sort((a, b) => String(a.due).localeCompare(String(b.due))),
      )
    },
    async saveReviewCard(row) {
      const now = nowIso()
      const next = {
        domain_id: LOCAL_DOMAIN_ID,
        card_key: row.cardKey,
        kind: row.kind,
        front: row.front,
        back: row.back,
        sig: row.sig,
        due: row.due,
        stability: row.stability,
        difficulty: row.difficulty,
        elapsed_days: row.elapsedDays,
        scheduled_days: row.scheduledDays,
        learning_steps: row.learningSteps,
        reps: row.reps,
        lapses: row.lapses,
        state: row.state,
        last_review: row.lastReview,
        last_rating: row.lastRating,
        updated_at: now,
      }
      const idx = state.review_cards.findIndex(
        (r) => r.domain_id === LOCAL_DOMAIN_ID && r.card_key === next.card_key,
      )
      if (idx >= 0) state.review_cards[idx] = { ...state.review_cards[idx], ...next }
      else state.review_cards.push({ ...next, first_seen: now })
      save(state)
      return clone(state.review_cards.find((r) => r.card_key === next.card_key))
    },
    async addReviewLog(entry) {
      state.review_logs.push({
        id: state.review_logs.length + 1,
        domain_id: LOCAL_DOMAIN_ID,
        card_key: entry.cardKey,
        rating: entry.rating,
        state: entry.state,
        due: entry.due,
        stability: entry.stability,
        difficulty: entry.difficulty,
        scheduled_days: entry.scheduledDays,
        elapsed_days: entry.elapsedDays,
        reviewed_at: entry.reviewedAt || nowIso(),
      })
      save(state)
      return null
    },
    async listReviewLogs({ since } = {}) {
      return clone(
        state.review_logs
          .filter((r) => r.domain_id === LOCAL_DOMAIN_ID)
          .filter((r) => !since || String(r.reviewed_at) >= since)
          .sort((a, b) => String(b.reviewed_at).localeCompare(String(a.reviewed_at))),
      )
    },

    // ------------------------------------------------------------ 导出 / 导入
    async exportAll() {
      return {
        format: 'ttarena',
        version: 3, // v3：+ pair_flags（组合避让）、tags.aliases（标签别名）
        exportedAt: nowIso(),
        tags: clone(state.tags),
        techniques: clone(state.techniques),
        battles: clone(state.battles),
        excluded_combos: clone(state.excluded_combos),
        pair_flags: clone(state.pair_flags),
      }
    },
    async importAll(payload) {
      const upsert = (list, rows, keyFn) => {
        const map = new Map(list.map((r) => [keyFn(r), r]))
        for (const row of rows || []) map.set(keyFn(row), { ...map.get(keyFn(row)), ...row })
        return [...map.values()]
      }
      if (payload.tags) state.tags = upsert(state.tags, payload.tags, (r) => r.id)
      if (payload.techniques) state.techniques = upsert(state.techniques, payload.techniques, (r) => r.id)
      if (payload.technique_parts) state.technique_parts = upsert(state.technique_parts, payload.technique_parts, (r) => `${r.parent_id}:${r.child_id}`)
      if (payload.battles) {
        const normalized = payload.battles.map((b) => ({
          ...b,
          tag_ids: normalizeTagIds(b.tag_ids),
          scenario_key: normalizeTagIds(b.tag_ids).join('+'),
        }))
        state.battles = upsert(state.battles, normalized, (r) => r.id)
      }
      if (payload.excluded_combos) {
        state.excluded_combos = upsert(
          state.excluded_combos,
          payload.excluded_combos,
          (r) => `${r.technique_id}:${r.scenario_key}`,
        )
      }
      if (payload.pair_flags) {
        state.pair_flags = upsert(
          state.pair_flags,
          payload.pair_flags.map((r) => ({
            ...r,
            a_id: r.a_id < r.b_id ? r.a_id : r.b_id,
            b_id: r.a_id < r.b_id ? r.b_id : r.a_id,
          })),
          (r) => `${r.a_id}:${r.b_id}:${r.scenario_key}`,
        )
      }
      save(state)
      return {
        tags: payload.tags?.length || 0,
        techniques: payload.techniques?.length || 0,
        technique_parts: payload.technique_parts?.length || 0,
        battles: payload.battles?.length || 0,
        excluded_combos: payload.excluded_combos?.length || 0,
        pair_flags: payload.pair_flags?.length || 0,
      }
    },

    /** 本地模式专属：清空所有数据 */
    async wipe() {
      const fresh = emptyState()
      seedIfEmpty(fresh)
      state.tags = fresh.tags
      state.techniques = []
      state.technique_parts = []
      state.battles = []
      state.excluded_combos = []
      state.pair_flags = []
      state.review_cards = []
      state.review_logs = []
      save(state)
    },
  }
}
