#!/usr/bin/env node
/**
 * 把飞书多维表格的导出（db/feishu/*.csv）转成一份可以直接执行的导入 SQL。
 *
 *   node scripts/import-feishu.mjs      →  写出 db/import-feishu.sql
 *
 * 为什么先生成 SQL、而不是直接写库：
 *   1. 生成过程带一致性校验（见下面 assertSame），对不上就直接退出，不会写半截数据；
 *   2. 生成的 SQL 可以进 git，以后换库 / 重建时能重放，也能人肉 review；
 *   3. 229 条技巧里有一堆多行文本，直接跑 SQL 比走 PostgREST 稳（也不受 Max Rows 截断）。
 *
 * 字段怎么映射的，见 db/feishu/README.md；这里是实现。
 */

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const SRC_TECHNIQUES = 'db/feishu/techniques.csv'
const SRC_APPLICATIONS = 'db/feishu/applications.csv'
const OUT = 'db/import-feishu.sql'

/**
 * 标签中文名 → 标签 id。必须和 db/seed-tags.sql 保持一致。
 * 对不上就直接报错，免得默默把「战术」这类新标签丢成空数组。
 */
const TAG_ID_BY_LABEL = new Map(
  Object.entries({
    发球: 'serve',
    接发球: 'receive',
    正手: 'forehand',
    反手: 'backhand',
    进攻: 'attack',
    拉下旋: 'loop_backspin',
    // 起下旋（open_backspin）已删除：与拉下旋同概念，2026-10-06 清理
    上旋球对攻: 'topspin_rally',
    // 速度（speed）已删除：线上用「球速」（power）
    步伐: 'footwork',
    找点: 'ball_tracking',
    实战: 'match_play',
    战术: 'tactics',
    训练方法: 'training_method',
  }),
)

/** 导入用的时间基准：技巧按 CSV 顺序倒序排（CSV 是按净效果排的，最有效的排最前） */
const TECHNIQUE_EPOCH = Date.parse('2026-09-17T12:00:00+08:00')

// ---------------------------------------------------------------------------
// 1. CSV 解析（RFC 4180：字段含逗号/换行时用双引号包起来，内部的双引号写成两个）
// ---------------------------------------------------------------------------
function parseCsv(text) {
  const src = text.replace(/^﻿/, '') // 飞书导出带 BOM
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  let i = 0

  while (i < src.length) {
    const ch = src[i]

    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i += 2
        } else {
          quoted = false
          i += 1
        }
      } else {
        field += ch
        i += 1
      }
      continue
    }

    if (ch === '"') {
      quoted = true
      i += 1
    } else if (ch === ',') {
      row.push(field)
      field = ''
      i += 1
    } else if (ch === '\r') {
      i += 1
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      i += 1
    } else {
      field += ch
      i += 1
    }
  }

  if (field !== '' || row.length) {
    row.push(field)
    rows.push(row)
  }

  const [header, ...body] = rows.filter((r) => r.some((c) => c.trim() !== ''))
  return body.map((cells) => Object.fromEntries(header.map((h, idx) => [h.trim(), cells[idx] ?? ''])))
}

/** 多选字段：飞书用 ", " 连接。标签名里没有逗号，所以直接按逗号切再 trim 就行 */
const splitMulti = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean)
const text = (v) => {
  const s = String(v ?? '').trim()
  return s === '' ? null : s
}

// ---------------------------------------------------------------------------
// 2. 读数据
// ---------------------------------------------------------------------------
const techniqueRows = parseCsv(readFileSync(resolve(root, SRC_TECHNIQUES), 'utf8'))
const applicationRows = parseCsv(readFileSync(resolve(root, SRC_APPLICATIONS), 'utf8'))

const failures = []
const fail = (msg) => failures.push(msg)

/** 名称 → 标签 id 数组（顺便校验标签都认识） */
function tagIdsOf(labelField, where) {
  return splitMulti(labelField).map((label) => {
    const id = TAG_ID_BY_LABEL.get(label)
    if (!id) fail(`${where}：认不出的标签「${label}」`)
    return id
  })
}

// --- 技巧 -------------------------------------------------------------------
const techniques = []
for (const [idx, r] of techniqueRows.entries()) {
  const name = text(r['技巧内容'])
  if (!name) continue // 2 条空名脏数据
  if (techniques.some((t) => t.name === name)) {
    fail(`技巧库第 ${idx + 2} 行：技巧名重复「${name}」`)
    continue
  }
  techniques.push({
    name,
    detail: text(r['技巧描述']),
    source: text(r['技巧来源']),
    problem: text(r['解决问题']),
    expectedTags: tagIdsOf(r['预计适用场景'], `技巧「${name}」的预计适用场景`),
    csvSuccesses: Number(r['成功次数'] || 0),
    csvFailures: Number(r['失败次数'] || 0),
  })
}
const techniqueByName = new Map(techniques.map((t) => [t.name, t]))

// --- 应用记录 ---------------------------------------------------------------
const real = [] // 有场景 → 进 applications
const historical = [] // 无场景 → 只计数，进 techniques.base_*
let droppedOrphans = 0

for (const [idx, r] of applicationRows.entries()) {
  const techniqueName = text(r['应用技巧'])
  const where = `应用记录第 ${idx + 2} 行`

  if (!techniqueName) {
    droppedOrphans += 1 // 2 条没关联技巧的
    continue
  }
  if (!techniqueByName.has(techniqueName)) {
    fail(`${where}：「应用技巧」对不上技巧库里的任何一条 —— ${techniqueName}`)
    continue
  }
  const result = r['结果'].trim() === '成功' ? 'success' : r['结果'].trim() === '失败' ? 'failure' : null
  if (!result) {
    fail(`${where}：「结果」只能是成功/失败，实际是「${r['结果']}」`)
    continue
  }

  const row = { techniqueName, result, note: text(r['备注']), where }

  if (splitMulti(r['应用场景']).length === 0) {
    historical.push(row)
    continue
  }

  const occurredOn = r['Date Created'].trim().replaceAll('/', '-') // 2026/09/15 → 2026-09-15
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn)) {
    fail(`${where}：日期看不懂 —— ${r['Date Created']}`)
    continue
  }
  real.push({ ...row, occurredOn, tagIds: tagIdsOf(r['应用场景'], `${where}的应用场景`) })
}

// --- 历史基线 ---------------------------------------------------------------
for (const row of historical) {
  const t = techniqueByName.get(row.techniqueName)
  t.baseSuccesses = (t.baseSuccesses || 0) + (row.result === 'success' ? 1 : 0)
  t.baseFailures = (t.baseFailures || 0) + (row.result === 'failure' ? 1 : 0)
}
for (const t of techniques) {
  t.baseSuccesses ??= 0
  t.baseFailures ??= 0
}

// --- 校验：基线 + 真实记录 必须等于飞书表里自己算好的那两个数 -----------------
for (const t of techniques) {
  const realSuccesses = real.filter((r) => r.techniqueName === t.name && r.result === 'success').length
  const realFailures = real.filter((r) => r.techniqueName === t.name && r.result === 'failure').length
  if (t.baseSuccesses + realSuccesses !== t.csvSuccesses || t.baseFailures + realFailures !== t.csvFailures) {
    fail(
      `技巧「${t.name}」：基线 ${t.baseSuccesses}/${t.baseFailures} + 真实 ${realSuccesses}/${realFailures} ` +
        `≠ 飞书表里的 ${t.csvSuccesses}/${t.csvFailures}`,
    )
  }
}

if (failures.length) {
  console.error(`✗ 校验没过（${failures.length} 条），没有写出任何文件：\n`)
  for (const f of failures.slice(0, 30)) console.error(`  · ${f}`)
  if (failures.length > 30) console.error(`  … 还有 ${failures.length - 30} 条`)
  process.exit(1)
}

// ---------------------------------------------------------------------------
// 3. 生成 SQL
// ---------------------------------------------------------------------------
/** 内容 → 稳定的 UUID v5，这样重复执行导入不会产生重复数据 */
function uuidv5(kind, seed) {
  const hash = createHash('sha1').update(`ttskills:${kind}:${seed}`).digest()
  const b = Buffer.from(hash.subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x50 // version 5
  b[8] = (b[8] & 0x3f) | 0x80 // RFC 4122 variant
  const hex = b.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const sqlText = (v) => (v == null ? 'null' : `'${String(v).replaceAll("'", "''")}'`)
const sqlArray = (ids) => (ids.length ? `array[${ids.map(sqlText).join(',')}]::text[]` : `'{}'::text[]`)
const sqlTimestamp = (ms) => `'${new Date(ms).toISOString()}'::timestamptz`

// 技巧：CSV 第 1 行最新 → 界面按 created_at desc 排，最有效的排最前
const techniqueIdByName = new Map()
const techniqueValues = techniques.map((t, i) => {
  const id = uuidv5('technique', t.name)
  techniqueIdByName.set(t.name, id)
  // 排序用的 created_at 是造出来的（导出里没有真实创建时间），按 CSV 顺序倒着排
  const createdAt = TECHNIQUE_EPOCH - i * 1000
  return `  (${sqlText(id)}, ${sqlText(t.name)}, ${sqlText(t.detail)}, ${sqlText(t.source)}, ` +
    `${sqlText(t.problem)}, ${sqlArray(t.expectedTags)}, ${t.baseSuccesses}, ${t.baseFailures}, ` +
    `${sqlTimestamp(createdAt)})`
})

// 记录：同一条技巧可能有多条内容完全一样的记录，用出现次数区分
const seen = new Map()
const applicationValues = real.map((r, i) => {
  const fingerprint = `${r.techniqueName}|${r.occurredOn}|${r.result}|${r.note || ''}`
  const nth = (seen.get(fingerprint) || 0) + 1
  seen.set(fingerprint, nth)

  const id = uuidv5('application', `${fingerprint}|${nth}`)
  const sortedTags = [...r.tagIds].sort()
  // 同一天的多条按顺序排开，历史页里读起来才顺
  const createdAt = Date.parse(`${r.occurredOn}T20:00:00+08:00`) + i * 1000

  return `  (${sqlText(id)}, ${sqlText(techniqueIdByName.get(r.techniqueName))}, ${sqlArray(sortedTags)}, ` +
    `${sqlText(sortedTags.join('+'))}, ${sqlText(r.result)}, ${sqlText(r.occurredOn)}, 'training', ` +
    `${sqlText(r.note)}, ${sqlTimestamp(createdAt)})`
})

const header = `-- ============================================================================
-- TTskills · 从飞书多维表格导入（自动生成，请勿直接修改本文件）
-- ============================================================================
-- 生成方式：node scripts/import-feishu.mjs
-- 数据来源：db/feishu/techniques.csv（技巧库）+ db/feishu/applications.csv（应用记录）
--
-- 导入内容：
--   · ${techniques.length} 条技巧（含来源 / 解决问题 / 预计适用场景）
--   · ${real.length} 条真实应用记录（有场景、有真实日期）
--   · ${techniques.filter((t) => t.baseSuccesses + t.baseFailures > 0).length} 条技巧的历史基线（成功 ${techniques.reduce((n, t) => n + t.baseSuccesses, 0)} / 失败 ${techniques.reduce((n, t) => n + t.baseFailures, 0)}）
--
-- 有意没导入：${historical.length} 条无场景的历史明细、${droppedOrphans} 条无技巧链接的记录、
--   84 条「关联技巧」、39 个「有助于」值、2 条空名技巧。原因见 db/feishu/README.md。
--
-- 幂等：技巧和记录都用「内容派生的固定 UUID」，重复执行只会覆盖自己，不会产生重复数据。
-- ============================================================================

begin;

-- ---------------------------------------------------------------------------
-- 0. 清掉初始化时的冒烟测试数据（一条叫 test 的技巧 + 它的 2 条记录）
-- ---------------------------------------------------------------------------
delete from applications
 where technique_id in (select id from techniques where name = 'test' and detail is null and source is null);
delete from techniques where name = 'test' and detail is null and source is null;

-- ---------------------------------------------------------------------------
-- 1. 技巧
--    created_at 是按 CSV 顺序造出来的（导出里没有真实创建时间）：
--    CSV 是按「净效果」排的，所以第 1 条最新 —— 界面按 created_at desc 排，最有效的排最前。
-- ---------------------------------------------------------------------------
insert into techniques (id, name, detail, source, problem, expected_tags,
                        base_successes, base_failures, created_at) values
`

const footer = `
on conflict (id) do update set
  name           = excluded.name,
  detail         = excluded.detail,
  source         = excluded.source,
  problem        = excluded.problem,
  expected_tags  = excluded.expected_tags,
  base_successes = excluded.base_successes,
  base_failures  = excluded.base_failures;

-- ---------------------------------------------------------------------------
-- 2. 应用记录（场景标签由触发器去重排序并派生 scenario_key，这里给的只是可读的初值）
-- ---------------------------------------------------------------------------
insert into applications (id, technique_id, tag_ids, scenario_key, result, occurred_on,
                          context, note, created_at) values
${applicationValues.join(',\n')}
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- 3. 导入结果
-- ---------------------------------------------------------------------------
select
  (select count(*) from techniques)                                   as 技巧总数,
  (select count(*) from techniques where base_successes + base_failures > 0) as 有历史基线,
  (select count(*) from applications)                                 as 应用记录数,
  (select count(distinct scenario_key) from applications)             as 场景数;

commit;
`

writeFileSync(resolve(root, OUT), header + techniqueValues.join(',\n') + footer)

console.log(`✓ 已生成 ${OUT}`)
console.log(`  技巧        ${techniques.length} 条`)
console.log(`  应用记录    ${real.length} 条（成功 ${real.filter((r) => r.result === 'success').length} / 失败 ${real.filter((r) => r.result === 'failure').length}）`)
console.log(`  历史基线    ${techniques.filter((t) => t.baseSuccesses + t.baseFailures > 0).length} 条技巧，成功 ${techniques.reduce((n, t) => n + t.baseSuccesses, 0)} / 失败 ${techniques.reduce((n, t) => n + t.baseFailures, 0)}`)
console.log(`  丢弃        ${historical.length} 条历史明细、${droppedOrphans} 条无技巧链接的记录、2 条空名技巧`)
console.log(`  校验        基线 + 真实记录 == 飞书表的成功/失败列（${techniques.length}/${techniques.length} 条全部一致）`)
