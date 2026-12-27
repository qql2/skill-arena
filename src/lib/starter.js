/**
 * Starter 示例。
 * ---------------------------------------------------------------------------
 * 免注册进站时先灌这一小份数据：4 条技巧、2 个场景、几场对决。
 * 目的不是「内容多」，而是让人一眼看懂三个概念怎么串起来：
 *   技巧 → 场景（标签组合）→ 同一场景下两两对决 → 排行榜
 *
 * 只有本地库为空时才会写入，用户自己加过东西就不再打扰。
 */

import { normalizeTagIds, scenarioKeyOf } from '../db/normalize.js'

const T = {
  chinTuck: 'starter-t-chin-tuck',
  monitor: 'starter-t-monitor',
  wallStand: 'starter-t-wall-stand',
  doorStretch: 'starter-t-door-stretch',
}

/** 场景键统一交给 scenarioKeyOf 算，避免和业务逻辑的排序规则不一致 */
const S = {
  neckSit: scenarioKeyOf(['neck', 'sitting']),
  shoulderStand: scenarioKeyOf(['shoulder', 'standing']),
}

/**
 * 技巧：expected_tags 是「预计在哪些场景用得上」。
 * 示例故意让每条技巧落在 1~2 个标签上，不追求面面俱到。
 */
const TECHNIQUES = [
  {
    id: T.chinTuck,
    name: '收下巴',
    detail: '下巴微收、后脑勺向上顶，保持 5 秒再放松，重复 10 次。',
    source: '示例数据',
    problem: '坐久了脖子前伸、后颈发紧。',
    expected_tags: ['neck', 'sitting'],
  },
  {
    id: T.monitor,
    name: '抬高显示器',
    detail: '把屏幕上沿调到与眼睛齐平，键盘靠近身体，避免低头前伸。',
    source: '示例数据',
    problem: '长期低头看屏幕，颈部负担大。',
    expected_tags: ['neck', 'sitting', 'desk_work'],
  },
  {
    id: T.wallStand,
    name: '靠墙站',
    detail: '后脑勺、肩胛、臀部贴墙，膝盖微屈，站立 2 分钟。',
    source: '示例数据',
    problem: '站姿塌肩、含胸。',
    expected_tags: ['standing', 'shoulder'],
  },
  {
    id: T.doorStretch,
    name: '门框胸肌拉伸',
    detail: '手肘与前臂贴门框，身体前倾至胸前有牵拉感，每侧 30 秒。',
    source: '示例数据',
    problem: '圆肩、胸肌紧张。',
    expected_tags: ['standing', 'shoulder'],
  },
]

/**
 * 对战：同一场景下两条技巧比一场，胜者积分上升。
 * 结果 a 表示 techniqueA 赢，b 表示 techniqueB 赢。
 */
const BATTLES = [
  { a: T.chinTuck, b: T.monitor, tags: ['neck', 'sitting'], result: 'a', daysAgo: 6, note: '久坐后脖颈僵，收下巴更快缓解' },
  { a: T.chinTuck, b: T.monitor, tags: ['neck', 'sitting'], result: 'a', daysAgo: 4, note: null },
  { a: T.monitor, b: T.chinTuck, tags: ['neck', 'sitting'], result: 'b', daysAgo: 2, note: '加班那天抬高显示器更省事' },
  { a: T.wallStand, b: T.doorStretch, tags: ['shoulder', 'standing'], result: 'b', daysAgo: 5, note: '拉伸当场就松了' },
  { a: T.wallStand, b: T.doorStretch, tags: ['shoulder', 'standing'], result: 'a', daysAgo: 1, note: '站着开会顺手靠墙' },
]

const DAY = 24 * 60 * 60 * 1000

function isoOf(now, daysAgo) {
  return new Date(now.getTime() - daysAgo * DAY).toISOString()
}

function dayOf(now, daysAgo) {
  return new Date(now.getTime() - daysAgo * DAY).toISOString().slice(0, 10)
}

/**
 * 示例数据的 id 前缀。
 * 示例技巧 / 示例对战都带前缀，用来把它们和用户自己录的数据分开：
 * 「本机还有 N 条没同步」要数用户自己的，同步也只搬用户自己的。
 */
export const STARTER_TECHNIQUE_PREFIX = 'starter-t-'
export const STARTER_BATTLE_PREFIX = 'starter-b-'

export function isStarterTechniqueId(id) {
  return typeof id === 'string' && id.startsWith(STARTER_TECHNIQUE_PREFIX)
}

export function isStarterBattleId(id) {
  return typeof id === 'string' && id.startsWith(STARTER_BATTLE_PREFIX)
}

/**
 * 从一份导出数据里剔掉 Starter 示例，只留用户自己的东西。
 * 示例技巧、它们的组合关系、牵涉示例技巧的对战与组合避让标记一起清掉；
 * 标签不算示例（用户也可能用同样几个标签），所以原样保留。
 */
export function withoutStarter(payload) {
  const source = payload || {}
  const allTechniques = source.techniques || []
  const starterIds = new Set(allTechniques.filter((t) => isStarterTechniqueId(t?.id)).map((t) => t.id))
  const techniques = allTechniques.filter((t) => !isStarterTechniqueId(t?.id))
  const touchStarter = (row) =>
    isStarterBattleId(row?.id) || starterIds.has(row?.a_id) || starterIds.has(row?.b_id)
  const parentStarter = (row) => isStarterTechniqueId(row?.parent_id) || isStarterTechniqueId(row?.child_id)

  return {
    ...source,
    techniques,
    technique_parts: (source.technique_parts || []).filter((row) => !parentStarter(row)),
    battles: (source.battles || []).filter((row) => !touchStarter(row)),
    pair_flags: (source.pair_flags || []).filter((row) => !touchStarter(row)),
  }
}

/** 用户自己的数据有多少条：统计提示与同步都用这个口径 */
export function countOwnData(payload) {
  const own = withoutStarter(payload)
  return {
    techniques: own.techniques.length,
    battles: own.battles.length,
  }
}

/** 判断当前已有的导入数据是不是「一份没动过的 Starter」（用来决定要不要提示可以清掉） */
export function isStarterOnly(techniques = []) {
  const ids = new Set(Object.values(T))
  return techniques.length > 0 && techniques.every((t) => ids.has(t.id))
}

/**
 * 生成可直接交给 db.importAll() 的 payload。
 * 字段与 exportAll() 完全一致，方便游客数据将来整体搬去云端。
 */
export function buildStarterPayload(now = new Date()) {
  return {
    format: 'ttarena',
    version: 3,
    exportedAt: now.toISOString(),
    tags: [],
    techniques: TECHNIQUES.map((t) => ({
      id: t.id,
      name: t.name,
      detail: t.detail,
      source: t.source,
      problem: t.problem,
      image_url: null,
      expected_tags: normalizeTagIds(t.expected_tags),
      is_active: true,
      created_at: isoOf(now, 7),
      updated_at: isoOf(now, 7),
    })),
    technique_parts: [],
    battles: BATTLES.map((b, i) => ({
      id: `starter-b-${i + 1}`,
      a_id: b.a,
      b_id: b.b,
      tag_ids: normalizeTagIds(b.tags),
      scenario_key: scenarioKeyOf(b.tags),
      result: b.result,
      occurred_on: dayOf(now, b.daysAgo),
      note: b.note,
      created_at: isoOf(now, b.daysAgo),
      updated_at: isoOf(now, b.daysAgo),
    })),
    excluded_combos: [],
    pair_flags: [],
  }
}

/** 示例覆盖的场景键，界面上用来提示「这两个场景是示例」 */
export const STARTER_SCENARIOS = [S.neckSit, S.shoulderStand]
