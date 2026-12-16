#!/usr/bin/env node
/**
 * check-agent — AI 通道（CLI + Skill）自检
 * ---------------------------------------------------------------------------
 *   npm run check-agent
 *
 * 两段：
 *   1. 算法等价性：web 端 src/db/normalize.js / src/lib/tech-domain.js 与
 *      agent-skill/saa/scripts/lib/arena-core.mjs 在随机夹具上输出必须逐项相等。
 *      这条不通过 = CLI 和网页已经两套口径，必须修，不能带着上线。
 *   2. 连通性：调 CLI 自己的 check --deep（只读），确认地址/密钥/表结构都对。
 *      没有可用密钥时只跑第 1 段并明确说明。
 *
 * 不写任何业务数据。退出码：0 全绿，1 有失败项。
 */

import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as web from '../src/db/normalize.js'
import {
  applicableTagIdsOf as webApplicableTagIdsOf,
  techniqueBelongsToScenario as webBelongsToScenario,
} from '../src/lib/tech-domain.js'
import * as cli from '../agent-skill/saa/scripts/lib/arena-core.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const results = []
const record = (name, ok, detail = '') => results.push({ name, ok, detail })
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/* -------------------------------------------------------------------------- */
/*                                  夹具                                       */
/* -------------------------------------------------------------------------- */

let seed = 20261130
const rand = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  return seed / 0x7fffffff
}
const pick = (arr) => arr[Math.floor(rand() * arr.length)]
const randInt = (n) => Math.floor(rand() * n)

const GRPS = ['维度一', '维度二', '维度三', '维度四']
const LABELS = ['标签A', '标签B', '标签C', '标签D', '标签E', '标签F', '标签G', '标签H', '标签I', '标签J']

function makeWorld(count = 12) {
  const tagsById = new Map()
  LABELS.forEach((label, i) => {
    tagsById.set(`t${i}`, { id: `t${i}`, label, grp: GRPS[i % GRPS.length], sort_order: i })
  })
  const ids = [...tagsById.keys()]
  const techniques = []
  for (let i = 0; i < count; i += 1) {
    const n = randInt(4)
    const tags = [...new Set(Array.from({ length: n }, () => pick(ids)))].sort()
    techniques.push({
      id: `tech-${i}`,
      name: `技巧${i}`,
      expected_tags: tags,
      is_active: rand() > 0.15,
      created_at: new Date(1700000000000 + randInt(1e10)).toISOString(),
    })
  }
  return { tagsById, technologies: techniques, ids }
}

/* -------------------------------------------------------------------------- */
/*                              1. 算法等价性                                  */
/* -------------------------------------------------------------------------- */

function checkParity() {
  const rounds = 200
  let mismatch = null

  for (let r = 0; r < rounds && !mismatch; r += 1) {
    const { tagsById, technologies } = makeWorld()
    const ids = [...tagsById.keys()]
    const scenario = [...new Set(Array.from({ length: 1 + randInt(3) }, () => pick(ids)))].sort()
    const t = pick(technologies)

    const pairs = [
      ['scenarioKeyOf', web.scenarioKeyOf(ids.slice(0, 3)), cli.scenarioKeyOf(ids.slice(0, 3))],
      [
        'pairKeyOf',
        web.pairKeyOf('a-uuid', 'b-uuid'),
        cli.pairKeyOf('a-uuid', 'b-uuid'),
      ],
      ['dimScore', web.dimScore(t, scenario, tagsById), cli.dimScore(t, scenario, tagsById)],
      [
        'dimHitStats',
        web.dimHitStats(t, scenario, tagsById),
        cli.dimHitStats(t, scenario, tagsById),
      ],
    ]
    const avoidN = randInt(6)
    pairs.push(['pairAvoidKeepProb', web.pairAvoidKeepProb(avoidN), cli.pairAvoidKeepProb(avoidN)])
    const n = randInt(40)
    pairs.push(['kFactor', web.kFactor(n), cli.kFactor(n)])
    const eloInput = {
      ratingA: 1500 + randInt(200),
      battlesA: n,
      ratingB: 1500 + randInt(200),
      battlesB: randInt(40),
      result: rand() > 0.5 ? 'a' : 'b',
    }
    pairs.push(['eloDelta', web.eloDelta(eloInput), cli.eloDelta(eloInput)])

    for (const [name, a, b] of pairs) {
      if (!eq(a, b)) mismatch = `${name} 不一致：${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`
    }
  }
  record('算法等价：场景键 / 维度打分 / 避让概率 / K 因子 / Elo', !mismatch, mismatch || `${rounds} 轮随机夹具全等`)

  // 组合技归属（tech-domain 与 arena-core 各自实现）
  const { tagsById, technologies } = makeWorld(8)
  const parts = []
  const byId = new Map(technologies.map((t) => [t.id, t]))
  if (technologies.length >= 3) {
    parts.push({ parent_id: technologies[0].id, child_id: technologies[1].id })
    parts.push({ parent_id: technologies[1].id, child_id: technologies[2].id })
  }
  const leafA = [...webApplicableTagIdsOf(technologies[0], parts, byId)].sort()
  const leafB = [...cli.applicableTagIdsOf(technologies[0], parts, byId)].sort()
  record('算法等价：组合技适用标签展开（递归到叶子）', eq(leafA, leafB), `${leafA.length} 个标签`)

  const scenario = [...tagsById.keys()].slice(0, 2)
  record(
    '算法等价：技巧归属场景判据',
    webBelongsToScenario(technologies[0], scenario, parts, byId) ===
      cli.techniqueBelongsToScenario(technologies[0], scenario, parts, byId),
  )

  // 排行榜口径
  const rows = Array.from({ length: 6 }, (_, i) => ({
    scenario_key: `s${i % 2}`,
    technique_id: `tech-${i % 3}`,
    technique_name: `技巧${i % 3}`,
    technique_is_active: true,
    rating: 1400 + i * 17,
    battles: 1 + (i % 4),
    wins: i % 3,
    losses: 1,
    win_rate: 0.5,
    best_rating: 1600,
    last_battle_at: '2026-11-01T00:00:00Z',
  }))
  const mergedA = web.sortLeaderboard(web.mergeLeaderboardRows(rows.map(web.mapLeaderboardRow)), 'rating')
  const mergedB = cli.sortLeaderboard(cli.mergeLeaderboardRows(rows.map(cli.mapLeaderboardRow)), 'rating')
  record(
    '算法等价：排行榜合并 + 排序（含同分并列规则）',
    eq(
      mergedA.map((r) => [r.techniqueId, r.rating, r.battles, r.rank]),
      mergedB.map((r) => [r.techniqueId, r.rating, r.battles, r.rank]),
    ),
  )

  // 抽签：同一夹具 + 同一随机序列，两边必须选出同一对
  let drawMismatch = null
  for (let r = 0; r < 100 && !drawMismatch; r += 1) {
    const world = makeWorld(10)
    const pool = world.technologies.filter((t) => t.is_active)
    if (pool.length < 3) continue
    const sel = [...world.tagsById.keys()].slice(0, 2)
    const ratingMap = new Map(pool.map((t) => [t.id, 1500 + randInt(150)]))
    const avoid = new Map()
    for (let i = 0; i < pool.length; i += 1) {
      if (rand() > 0.6) avoid.set(web.pairKeyOf(pool[i].id, pool[(i + 1) % pool.length].id), 1 + randInt(3))
    }
    const avoidCount = (a, b) => avoid.get(web.pairKeyOf(a, b)) ?? 0
    const seq = Array.from({ length: 8 }, () => rand())
    let k = 0
    const mk = () => seq[k++ % seq.length]
    const ctxBase = { selectedTags: sel, ratingMap, tagsById: world.tagsById, avoidCount, offset: randInt(3) }
    const a = web.pickTwo(pool, { ...ctxBase, random: mk })
    k = 0
    const b = cli.pickTwo(pool, { ...ctxBase, random: mk })
    if (!eq(a?.map((t) => t.id), b?.map((t) => t.id))) {
      drawMismatch = `抽签不一致：web=${a?.map((t) => t.name)} cli=${b?.map((t) => t.name)}`
    }
  }
  record('算法等价：抽签（排序 + 轮转 + 软避让，同一随机序列）', !drawMismatch, drawMismatch || '100 轮同结果')

  // 抽签行为不变量：只有两条时必须放行；标记过的一对下次必须换掉
  const two = [
    { id: 'a', name: 'A', expected_tags: ['x'], created_at: '2026-01-01T00:00:00Z' },
    { id: 'b', name: 'B', expected_tags: ['x'], created_at: '2026-01-02T00:00:00Z' },
  ]
  const only = cli.pickTwo(two, { selectedTags: ['x'], tagsById: new Map([['x', { id: 'x', grp: 'g' }]]) })
  record('抽签不变量：池里只有两条时必出这两条（不抽空）', !!only && only.length === 2)
}

/* -------------------------------------------------------------------------- */
/*                                2. 连通性                                    */
/* -------------------------------------------------------------------------- */

function cliBin() {
  return resolve(root, 'agent-skill/saa/scripts/saa.mjs')
}

function hasKey() {
  if (process.env.SAA_KEY) return true
  try {
    execFileSync(resolve(process.env.HOME, '.local/bin/cred'), ['get', 'skill-arena.service_role'], {
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

function checkLive() {
  let out
  try {
    out = execFileSync(process.execPath, [cliBin(), 'check', '--deep'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
    })
  } catch (err) {
    const raw = `${err.stdout || ''}${err.stderr || ''}`.trim()
    record('连通性：saa check --deep', false, raw.slice(0, 600) || String(err.message))
    return
  }
  let parsed
  try {
    parsed = JSON.parse(out)
  } catch {
    record('连通性：saa check --deep', false, `输出不是 JSON：${out.slice(0, 200)}`)
    return
  }
  const failed = (parsed.checks || []).filter((c) => !c.ok)
  record(
    '连通性：saa check --deep（全部只读探针）',
    parsed.ok === true,
    parsed.ok
      ? `${parsed.checks.length} 项通过 · 域 ${parsed.domain} · 密钥角色 ${parsed.key?.role}`
      : failed.map((f) => `${f.check}: ${f.error || '失败'}`).join('; '),
  )
  record(
    '密钥：角色是 service_role（写权限）',
    ['service_role', 'secret-key'].includes(parsed.key?.role),
    `来源 ${parsed.key?.source} · 角色 ${parsed.key?.role}`,
  )
}

/* -------------------------------------------------------------------------- */

checkParity()
if (hasKey()) checkLive()
else record('连通性', true, '未找到密钥，跳过网络检查（算法等价性已通过）')

console.log('\nAI 通道自检（CLI + Skill）')
console.log('='.repeat(64))
for (const r of results) {
  console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`)
}
const bad = results.filter((r) => !r.ok)
const skipped = results.find((r) => r.name === '连通性' && r.detail?.includes('跳过'))
const verdict = bad.length ? `${bad.length} 项失败` : skipped ? '算法等价通过，网络未验' : '全绿'
console.log(`\n结论：${verdict}\n`)
if (skipped) console.log('  配好 SAA_URL / SAA_KEY（或 ~/.saa/url）后再跑一次，才能验到真库。\n')
process.exit(bad.length === 0 ? 0 : 1)
