#!/usr/bin/env node
/**
 * 场景口径自检脚本（汇总 / 仅本场景）
 * ---------------------------------------------------------------------------
 * 排行榜的核心语义是「场景 = 标签集合，多一个标签 = 范围更小」：
 *
 *   {正手} ⊇ {正手, 拉下旋}
 *
 * 所以选「正手」时（汇总口径）必须包含「正手 + 拉下旋」的记录，选「拉下旋」时也一样。
 * 这个脚本就是把这套语义固化成回归测试 —— 改统计逻辑、改视图、改合并规则之后跑一遍，
 * 确认没有把包含关系弄反、也没有把同一条记录算两遍：
 *
 *   npm run check-scenarios
 *
 * 它会依次检查：
 *   1. 场景清单可读（数据够不够跑断言）
 *   2. 汇总口径 = 所有「确切超集」场景之和（用 scenario_stats 独立算一遍来对账）
 *   3. 精确口径 = 恰好等于该标签组合的那一个场景
 *   4. 包含关系：范围大的场景 ⊇ 范围小的场景（样本量 + 技巧集合两个维度）
 *   5. 合并后的排行榜字段与 rank 连续
 *
 * 两种跑法：
 *   · 默认（不写任何数据）：用 db/import-feishu.sql 里的真实记录灌进本地 provider，
 *     在内存里跑断言。不碰浏览器数据、不连数据库，离线可跑。
 *     没有这个文件时退回内置样例数据（也可以用 --fixture 强制用样例）。
 *   · 配了 .env 的 VITE_DB_URL 时：再对真实数据库跑一遍同样的断言（只读，
 *     约 2×场景数 次查询）。这条才验证得了 PostgREST 的 tag_ids=cs.{...} 数组包含。
 *
 * 数据库模式下如果读到 0 个场景，多半是开了登录墙（db/security-supabase-auth.sql）——
 * 那属于预期行为，脚本会跳过而不是报错，用 npm run check-auth 验证登录后的读取。
 *
 * 只想验连通性 / 表结构 / 读写，用 npm run check-db。
 */

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { createDbFromConfig } from '../src/db/index.js'
import { containsAllTags, normalizeTagIds, scenarioKeyOf } from '../src/db/normalize.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

let failed = 0
let checked = 0

function ok(name, detail = '') {
  checked += 1
  console.log(`  \u2713 ${name}${detail ? ` — ${detail}` : ''}`)
}

function bad(name, detail = '') {
  checked += 1
  failed += 1
  console.log(`  \u2717 ${name}${detail ? ` — ${detail}` : ''}`)
}

function step(title) {
  console.log(`\n${title}`)
}

/* ===========================================================================
 * 数据来源
 * ======================================================================== */

/** 内存版 localStorage，喂给本地 provider —— 不碰真实浏览器数据 */
function memoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

/**
 * 解析 db/import-feishu.mjs 生成的导入 SQL。
 * 按 insert 语句分块解析，避免把 applications 行里的技巧 uuid 当成技巧名。
 */
function parseImportSql(text) {
  const techniques = []
  const applications = []
  const seen = new Set()

  for (const block of text.split(/^insert into /m).slice(1)) {
    const table = block.slice(0, block.search(/\s/))

    if (table === 'techniques') {
      const re = /^ {2}\('([0-9a-fA-F-]{36})', '([^']*)'/gm
      let m
      while ((m = re.exec(block))) {
        if (seen.has(m[1])) continue
        seen.add(m[1])
        techniques.push({
          id: m[1],
          name: m[2],
          detail: null,
          source: null,
          problem: null,
          expected_tags: [],
          base_successes: 0,
          base_failures: 0,
          is_active: true,
          created_at: '2026-01-01T00:00:00.000Z',
        })
      }
    }

    if (table === 'applications') {
      const re =
        /^ {2}\('([0-9a-fA-F-]{36})', '([0-9a-fA-F-]{36})', array\[([^\]]*)\]::text\[\], '([^']*)', '(success|failure)', '([0-9-]+)'/gm
      let m
      while ((m = re.exec(block))) {
        const tagIds = normalizeTagIds(
          m[3].split(',').map((x) => x.replace(/['\s]/g, '')).filter(Boolean),
        )
        applications.push({
          id: `import-${applications.length + 1}`,
          technique_id: m[2],
          tag_ids: tagIds,
          scenario_key: tagIds.join('+'),
          result: m[5],
          occurred_on: m[6],
          context: 'training',
          opponent: null,
          note: null,
          created_at: '2026-01-01T00:00:00.000Z',
        })
      }
    }
  }

  return { techniques, applications }
}

/**
 * 内置样例：没有导入文件时用。
 * 刻意包含「只在组合里出现过的标签」（receive）—— 它的精确口径是空的，
 * 而汇总口径非空，正是「选正手看到空榜」那个问题的缩影。
 */
function fixture() {
  const tag = (id, label, grp, sort_order) => ({ id, label, grp, sort_order, created_at: '2026-01-01T00:00:00.000Z' })
  const tags = [
    tag('forehand', '正手', '手别', 30),
    tag('backhand', '反手', '手别', 40),
    tag('loop_backspin', '拉下旋', '球性与意图', 60),
    tag('topspin_rally', '上旋球对攻', '球性与意图', 80),
    tag('receive', '接发球', '发接环节', 20),
    tag('footwork', '步伐', '移动与实战', 90),
  ]

  const technique = (id, name) => ({
    id,
    name,
    detail: null,
    source: null,
    problem: null,
    expected_tags: [],
    base_successes: 0,
    base_failures: 0,
    is_active: true,
    created_at: '2026-01-01T00:00:00.000Z',
  })
  const techniques = [
    technique('fix-1', '正手拉下旋亮板头'),
    technique('fix-2', '转左肩找球'),
    technique('fix-3', '反手瞬间加速'),
  ]

  const rows = [
    [['forehand', 'loop_backspin'], 'success', 'fix-1'],
    [['forehand', 'loop_backspin', 'topspin_rally'], 'failure', 'fix-1'],
    [['forehand'], 'failure', 'fix-2'],
    [['loop_backspin'], 'success', 'fix-3'],
    [['backhand', 'loop_backspin'], 'success', 'fix-3'],
    [['footwork', 'forehand', 'loop_backspin'], 'success', 'fix-2'],
    [['topspin_rally'], 'success', 'fix-1'],
    [['backhand'], 'failure', 'fix-3'],
    [['receive', 'topspin_rally'], 'success', 'fix-2'], // receive 只出现在组合里
  ]
  const applications = rows.map(([tagIds, result, techniqueId], i) => {
    const sorted = normalizeTagIds(tagIds)
    return {
      id: `fix-app-${i + 1}`,
      technique_id: techniqueId,
      tag_ids: sorted,
      scenario_key: sorted.join('+'),
      result,
      occurred_on: `2026-01-${String(i + 1).padStart(2, '0')}`,
      context: 'training',
      opponent: null,
      note: null,
      created_at: '2026-01-01T00:00:00.000Z',
    }
  })

  return { tags, techniques, applications }
}

/* ===========================================================================
 * 断言核心
 * ======================================================================== */

const sum = (list, pick) => list.reduce((n, x) => n + pick(x), 0)
const labelOf = (tagIds, tags) =>
  normalizeTagIds(tagIds)
    .map((id) => tags.find((t) => t.id === id)?.label || id)
    .join(' + ')

/**
 * 对任意一个 db（本地或真实数据库）跑全部断言。
 * 期望值全部从 scenario_stats 独立算出来，再和 technique_scenario_stats 合并出来的
 * 排行榜对账 —— 两条不同的代码路径算出同一个数，才算真的对。
 */
async function runChecks(db, { label, tags }) {
  const stats = await db.scenarios.stats()
  const scenarios = stats.filter((s) => s.tag_ids?.length)

  step(`${label} · 1) 场景清单`)
  if (!scenarios.length) {
    console.log('  （读不到任何场景，跳过。开了登录墙时属于预期行为，用 npm run check-auth 验证。）')
    return { scenarios: 0 }
  }
  ok('场景清单可读', `${scenarios.length} 个场景 / ${sum(scenarios, (s) => s.attempts)} 条记录`)

  const byKey = new Map(scenarios.map((s) => [s.scenario_key, s]))

  /** 定义：某个标签范围的「汇总」= 所有确切超集场景之和 */
  const expectedAggregate = (tagIds) => {
    const hit = scenarios.filter((s) => containsAllTags(s.tag_ids, tagIds))
    return {
      scenarios: hit,
      attempts: sum(hit, (s) => s.attempts),
      successes: sum(hit, (s) => s.successes),
    }
  }

  // 每个确切场景都查一遍两种口径（同一个场景只查一次，结果缓存）
  const cache = new Map()
  const rankingOf = async (tagIds, includeSubScenarios) => {
    const key = `${scenarioKeyOf(tagIds)}|${includeSubScenarios ? 'sub' : 'exact'}`
    if (!cache.has(key)) {
      cache.set(key, await db.ranking({ tagIds, includeSubScenarios, sortBy: 'successes' }))
    }
    return cache.get(key)
  }

  step(`${label} · 2) 汇总口径 = 所有更细场景之和（不重复计数）`)
  let aggregateFail = 0
  for (const s of scenarios) {
    const expected = expectedAggregate(s.tag_ids)
    const rows = await rankingOf(s.tag_ids, true)
    const attempts = sum(rows, (r) => r.attempts)
    const successes = sum(rows, (r) => r.successes)
    if (attempts !== expected.attempts || successes !== expected.successes) {
      aggregateFail += 1
      bad(
        `「${labelOf(s.tag_ids, tags)}」汇总对不上`,
        `期望 ${expected.successes}/${expected.attempts}（${expected.scenarios.length} 个更细场景），实际 ${successes}/${attempts}`,
      )
    }
  }
  if (!aggregateFail) {
    ok(
      '每个场景的汇总数 = 其所有确切超集场景之和',
      `${scenarios.length} 个场景全部对账一致`,
    )
  }

  step(`${label} · 3) 精确口径 = 恰好这一个标签组合`)
  let exactFail = 0
  for (const s of scenarios) {
    const rows = await rankingOf(s.tag_ids, false)
    const attempts = sum(rows, (r) => r.attempts)
    if (attempts !== s.attempts) {
      exactFail += 1
      bad(`「${labelOf(s.tag_ids, tags)}」精确数不对`, `期望 ${s.attempts}，实际 ${attempts}`)
    }
    const stray = rows.filter((r) => scenarioKeyOf(r.tagIds) !== s.scenario_key)
    if (stray.length) {
      exactFail += 1
      bad(`「${labelOf(s.tag_ids, tags)}」精确口径混进了别的场景`, stray.map((r) => scenarioKeyOf(r.tagIds)).join('、'))
    }
  }
  if (!exactFail) ok('精确口径只统计标签完全相同的记录', `${scenarios.length} 个场景全部一致`)

  step(`${label} · 4) 包含关系：范围大的场景 ⊇ 范围小的场景`)
  let pairCount = 0
  let pairFail = 0
  for (const narrow of scenarios) {
    const wideList = scenarios.filter(
      (s) =>
        s.scenario_key !== narrow.scenario_key &&
        narrow.tag_ids.every((t) => s.tag_ids.includes(t)),
    )
    if (!wideList.length) continue
    const narrowRows = await rankingOf(narrow.tag_ids, true)
    const narrowAttempts = sum(narrowRows, (r) => r.attempts)
    const narrowTechniques = new Set(narrowRows.map((r) => r.techniqueId))

    for (const wide of wideList) {
      pairCount += 1
      const wideRows = await rankingOf(wide.tag_ids, true)
      const wideAttempts = sum(wideRows, (r) => r.attempts)
      const missing = wideRows.filter((r) => !narrowTechniques.has(r.techniqueId))
      const lostAttempts = wideRows.some((r) => {
        const inWide = narrowRows.find((n) => n.techniqueId === r.techniqueId)
        return !inWide || inWide.attempts < r.attempts
      })
      if (missing.length || lostAttempts || narrowAttempts < wideAttempts) {
        pairFail += 1
        bad(
          `「${labelOf(wide.tag_ids, tags)}」（窄）没有被「${labelOf(narrow.tag_ids, tags)}」（宽）包含`,
          `宽 ${narrowAttempts} 条 / 窄 ${wideAttempts} 条` +
            (missing.length ? `；窄场景的技巧丢了：${missing.map((r) => r.techniqueName).join('、')}` : ''),
        )
      }
    }
  }
  if (!pairFail) {
    ok(
      '所有「标签更多 = 范围更小」的场景对都满足包含关系',
      `检查了 ${pairCount} 对（样本量与技巧集合都验了）`,
    )
  }

  step(`${label} · 5) 排行榜字段与排名`)
  const sampleKey = [...scenarios].sort((a, b) => b.attempts - a.attempts)[0]
  const sampleRows = await rankingOf(sampleKey.tag_ids, true)
  const brokenRank = sampleRows.some((r, i) => r.rank !== i + 1)
  const brokenField = sampleRows.some(
    (r) => !r.techniqueId || !r.techniqueName || r.attempts !== r.successes + r.failures,
  )
  if (brokenRank) bad('rank 不是从 1 连续递增', JSON.stringify(sampleRows.map((r) => r.rank)))
  else if (brokenField) bad('有行的字段不完整（techniqueName 空？成功+失败 ≠ 尝试？）')
  else {
    ok(
      `「${labelOf(sampleKey.tag_ids, tags)}」排行榜正常`,
      `${sampleRows.length} 条技巧，第一名 ${sampleRows[0] ? `${sampleRows[0].techniqueName} ${sampleRows[0].successes}/${sampleRows[0].attempts}` : '（空）'}`,
    )
  }

  // 只在组合里出现过的标签：选它时精确口径是空的，汇总口径才有数据。
  // 这正是「默认要汇总」的原因 —— 顺手报出来，免得以后有人把默认值改回精确。
  const usedKeys = new Set(scenarios.map((s) => s.scenario_key))
  const allTags = [...new Set(scenarios.flatMap((s) => s.tag_ids))]
  const lonelyTags = []
  for (const id of allTags) {
    if (usedKeys.has(id)) continue
    const agg = await rankingOf([id], true)
    if (agg.length) lonelyTags.push({ id, attempts: sum(agg, (r) => r.attempts) })
  }
  if (lonelyTags.length) {
    console.log(
      `  ! 提示：${lonelyTags.length} 个标签从来没被单独记录过，选它时精确口径是空的、` +
        `汇总口径才有数据：${lonelyTags
          .map((t) => `${labelOf([t.id], tags)}（${t.attempts} 条）`)
          .join('、')}`,
    )
  }

  return { scenarios: scenarios.length, pairs: pairCount }
}

/* ===========================================================================
 * 跑起来
 * ======================================================================== */

const importFile = resolve(root, 'db/import-feishu.sql')
const forceFixture = process.argv.includes('--fixture') || process.env.TT_FIXTURE === '1'
const payload =
  !forceFixture && existsSync(importFile)
    ? parseImportSql(readFileSync(importFile, 'utf8'))
    : { techniques: [], applications: [] }

const useImport = payload.applications.length > 0
const data = useImport ? payload : fixture()

console.log('\nTTskills 场景口径自检（汇总 / 仅本场景）')
console.log('='.repeat(52))
console.log(
  `  数据来源 : ${
    useImport
      ? `db/import-feishu.sql（${data.techniques.length} 条技巧 / ${data.applications.length} 条记录）`
      : forceFixture
        ? '内置样例（--fixture 强制）'
        : '内置样例（没有可用的 db/import-feishu.sql）'
  }`,
)
console.log('  跑法     : 本地 provider（内存，不碰浏览器数据、不连数据库）')

// 本地 provider 直接读全局 localStorage —— 换成内存版，绝不碰真实浏览器数据
globalThis.localStorage = memoryStorage()

const localDb = createDbFromConfig({ provider: 'local' })
const localTags = useImport ? [] : data.tags
await localDb.importAll({ tags: localTags, techniques: data.techniques, applications: data.applications })
const localTagsList = await localDb.tags.list()
const localResult = await runChecks(localDb, { label: '本地 provider', tags: localTagsList })

/* ---------------------------------------------------------------------------
 * 配了数据库就再对真实库跑一遍：这条才验证得了 PostgREST 的 tag_ids=cs.{...}
 * ------------------------------------------------------------------------ */
function loadDotEnv() {
  try {
    const out = {}
    for (const line of readFileSync(resolve(root, '.env'), 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq === -1) continue
      let value = trimmed.slice(eq + 1).trim()
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      out[trimmed.slice(0, eq).trim()] = value
    }
    return out
  } catch {
    return {}
  }
}

const dotenv = loadDotEnv()
const env = (key) => (process.env[key] !== undefined ? process.env[key] : dotenv[key]) || ''
let base = String(env('VITE_DB_URL')).trim().replace(/\/+$/, '')
if (/^https?:\/\/[^/]+\.supabase\.co$/i.test(base)) base = `${base}/rest/v1`

let dbSkipped = false
if (!base) {
  console.log('\n（没配 VITE_DB_URL，跳过真实数据库。要一起验就按 README 配好 .env。）')
} else {
  const cfg = {
    provider: 'postgrest',
    base,
    key: String(env('VITE_DB_KEY') || '').trim(),
    secret: String(env('VITE_DB_SECRET') || '').trim(),
  }
  console.log(`\n  数据库   : ${base}`)
  const db = createDbFromConfig(cfg)

  // 连不上不算「口径不对」：这里只验语义，连通性交给 npm run check-db
  let reachable = true
  try {
    await db.ping()
  } catch (err) {
    reachable = false
    dbSkipped = true
    console.log(`  ! 跳过真实数据库：${err.message}`)
    console.log('  （只是没连上，不影响上面的本地断言；连通性排查用 npm run check-db）')
  }

  if (reachable) {
    try {
      const tags = await db.tags.list()
      await runChecks(db, { label: '真实数据库', tags })
    } catch (err) {
      bad('真实数据库自检失败', err.message)
    }
  }
}

console.log(`\n${'='.repeat(52)}`)
if (failed === 0) {
  console.log(
    `全部通过 ✅  ${checked} 项断言，本地 provider 检查了 ${localResult.scenarios} 个场景` +
      `${dbSkipped ? '（真实数据库这次没连上，已跳过）' : ''}。\n`,
  )
  process.exit(0)
}
console.log(`有 ${failed} 项没通过   包含关系被弄反或重复计数了，按上面的提示排查后重跑\n`)
process.exit(1)
