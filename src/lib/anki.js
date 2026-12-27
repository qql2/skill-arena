/**
 * 记忆卡（Anki 接入）—— 纯前端可算，不新增表、不改线上库。
 * ---------------------------------------------------------------------------
 * 这里只做四件事：
 *   1. 按配置把「场景 → 冠军/亚军 → 怎么做」拼成卡片（正面稳定，重复导入走「更新已有笔记」）；
 *   2. 序列化成 Anki 文本导入格式（UTF-8，tab 分隔，Front/Back + 标签列）；
 *   3. 用 localStorage 里的上次导出快照判断「换王」，零后端；
 *   4. 可选的 AnkiConnect 直连（探活失败就静默降级成只给文件）。
 */

import { START_RATING, dimHitStats } from '../db/normalize.js'
import { techniqueBelongsToScenario } from './tech-domain.js'
import { scenarioLabel, todayIso } from './format.js'

const CONFIG_PREFIX = 'skill-arena.anki.config.'
const SNAPSHOT_PREFIX = 'skill-arena.anki.snapshot.'

export const ANKI_ENDPOINT = 'http://127.0.0.1:8765'

export const MIN_BATTLES_OPTIONS = [
  { value: 1, label: '打过 1 场就收' },
  { value: 3, label: '至少 3 场（推荐）' },
  { value: 5, label: '至少 5 场' },
  { value: 10, label: '至少 10 场' },
]

export const PER_SCENARIO_OPTIONS = [
  { value: 1, label: '只记冠军' },
  { value: 2, label: '冠军 + 备选' },
]

export const KING_CHANGE_OPTIONS = [
  { value: 'update', label: '更新同一张卡', hint: '背面加一行「上一任」' },
  { value: 'history', label: '另留一张历史卡', hint: '额外记一张「上一任是谁」' },
  { value: 'tagSuspend', label: '旧卡打标并暂停', hint: '额外留一张退位卡，直连时自动暂停' },
  { value: 'none', label: '都不处理', hint: '只更新场景卡，不提上一任' },
]

export const SCOPE_OPTIONS = [
  { value: 'all', label: '全部卡片' },
  { value: 'changed', label: '只导有变化的' },
]

export const KIND_LABELS = {
  scenario: '场景卡',
  contrast: '辨析卡',
  technique: '技巧卡',
  history: '历史卡',
  retired: '退位卡',
}

/** 什么都不配也能用：这些默认值就是产品的开箱状态 */
export function makeDefaultConfig(domainName) {
  const name = String(domainName || '').trim() || '默认知识库'
  return {
    deckName: `技巧竞技场::${name}`,
    scenarioCards: true,
    contrastCards: true,
    techniqueCards: false,
    minBattles: 3,
    perScenario: 1,
    showRecord: true,
    kingChange: 'update',
    scope: 'all',
    images: false,
    singleTechniqueCards: true,
    requireVersus: true,
  }
}

/** 读回来的配置可能来自旧版本：逐项校验，坏值一律回落默认值 */
export function normalizeConfig(raw, domainName) {
  const base = makeDefaultConfig(domainName)
  if (!raw || typeof raw !== 'object') return base
  const bool = (v, fallback) => (typeof v === 'boolean' ? v : fallback)
  const oneOf = (v, list, fallback) => (list.includes(v) ? v : fallback)
  return {
    deckName: String(raw.deckName || '').trim() || base.deckName,
    scenarioCards: bool(raw.scenarioCards, base.scenarioCards),
    contrastCards: bool(raw.contrastCards, base.contrastCards),
    techniqueCards: bool(raw.techniqueCards, base.techniqueCards),
    minBattles: oneOf(Number(raw.minBattles), [1, 3, 5, 10], base.minBattles),
    perScenario: oneOf(Number(raw.perScenario), [1, 2], base.perScenario),
    showRecord: bool(raw.showRecord, base.showRecord),
    kingChange: oneOf(raw.kingChange, ['update', 'history', 'tagSuspend', 'none'], base.kingChange),
    scope: oneOf(raw.scope, ['all', 'changed'], base.scope),
    images: bool(raw.images, base.images),
    singleTechniqueCards: bool(raw.singleTechniqueCards, base.singleTechniqueCards),
    requireVersus: bool(raw.requireVersus, base.requireVersus),
  }
}

// ---------------------------------------------------------------- localStorage

function readJson(key) {
  try {
    const raw = window.localStorage.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* 隐私模式 / 配额满：只在本次会话里生效 */
  }
}

export function loadConfig(domainId, domainName) {
  if (!domainId) return makeDefaultConfig(domainName)
  return normalizeConfig(readJson(`${CONFIG_PREFIX}${domainId}`), domainName)
}

export function saveConfig(domainId, config) {
  if (!domainId) return
  writeJson(`${CONFIG_PREFIX}${domainId}`, config)
}

/** 快照：上次真正导出/写入 Anki 时，每个场景的冠军与亚军（用来判断换王） */
export function loadSnapshot(domainId) {
  if (!domainId) return null
  const snap = readJson(`${SNAPSHOT_PREFIX}${domainId}`)
  if (!snap || !snap.champions) return null
  return {
    at: snap.at || null,
    champions: snap.champions || {},
    runnerUps: snap.runnerUps || {},
    // 上一任冠军要一直留在卡上（不是只留到下次导出），否则下次更新会把「上一任」抹掉
    predecessors: snap.predecessors || {},
    // 卡片指纹：正面/背面/标签的组合。内容变了（含新开卡型、改了做法）才算「有变化」，
    // 这样「只导有变化的」不会漏掉新卡，也不会因为换了一天就整批重导。
    cards: snap.cards || null,
  }
}

export function saveSnapshot(domainId, { champions, runnerUps, predecessors, cards } = {}) {
  if (!domainId) return null
  const snap = {
    at: new Date().toISOString(),
    champions: champions || {},
    runnerUps: runnerUps || {},
    predecessors: predecessors || {},
    cards: cards || {},
  }
  writeJson(`${SNAPSHOT_PREFIX}${domainId}`, snap)
  return snap
}

// ---------------------------------------------------------------- 小工具

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function pct(winRate) {
  return `${Math.round((Number(winRate) || 0) * 100)}%`
}

/** 详情里用户通常一行一步；拆成步骤，单行就原样保留 */
function stepLines(detail) {
  const lines = String(detail || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  return lines
}

function stepsHtml(detail) {
  const lines = stepLines(detail)
  if (!lines.length) return '<i>还没写具体做法。</i>'
  if (lines.length === 1) return esc(lines[0])
  return lines
    .map((line, i) => {
      const already = /^(\d+[.、)]|[-*·])/.test(line)
      return already ? esc(line) : `${i + 1}. ${esc(line)}`
    })
    .join('<br>')
}

/** 稳定的卡片指纹（djb2）：只用来判断「这张卡的内容是否变了」，不参与导出 */
function sigOf(text) {
  let h = 5381
  for (let i = 0; i < text.length; i += 1) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0
  return h.toString(36)
}

function cardSignature(card) {
  return sigOf(`${card.front}\n${card.back}\n${(card.tags || []).join(' ')}`)
}

function imageHtml(url) {
  const src = String(url || '').trim()
  if (!/^https?:\/\//i.test(src)) return ''
  return `<br><br><img src="${esc(src)}" style="max-width:100%">`
}

function sortRows(rows) {
  return [...rows].sort(
    (a, b) =>
      b.rating - a.rating ||
      b.battles - a.battles ||
      b.winRate - a.winRate ||
      String(a.techniqueName).localeCompare(String(b.techniqueName), 'zh-Hans-CN'),
  )
}

/** 为什么是它：战绩 + 标签适配度，两句人话。hasRecord 时战绩已单独一行，正文不再重复数字 */
function whyWin(row, rows, label, tagIds, tagsById, tech, hasRecord = false) {
  // 唯一答案已经在标题里写了，没有对手也就谈不上「赢在哪」，不再补一句解释
  if (!(row.battles > 0)) return ''
  const dims = dimHitStats(tech, tagIds, tagsById)
  let text = ''
  if (!hasRecord) {
    const bits = [`在「${label}」打了 ${row.battles} 场，胜率 ${pct(row.winRate)}`]
    const second = rows[1]
    if (second) {
      const lead = row.rating - second.rating
      bits.push(lead > 0 ? `积分比第二名高 ${lead} 分` : '积分和后面几位很接近，靠胜率更稳')
    }
    text = `${bits.join('，')}。`
  }
  if (dims.hits > 0) {
    text += `它标注的适用标签覆盖了这个场景的 ${dims.hits} 个维度，更对题。`
  } else {
    text += '它的适用标签没有直接标注这个场景，是从实战里打出来的。'
  }
  return text
}

/** 亚军更擅长哪些别的场景：跨场景都当冠军的地方，按场次取前三个 */
function otherStrength(row, sceneIdx, currentKey, sceneLabelOf) {
  const tid = row.techniqueId
  const wins = []
  for (const [key, rows] of sceneIdx) {
    if (key === currentKey) continue
    if (rows[0]?.techniqueId !== tid) continue
    wins.push({ key, battles: rows[0].battles, label: sceneLabelOf(key) })
  }
  wins.sort((a, b) => b.battles - a.battles)
  return wins.slice(0, 3).map((w) => w.label)
}

// ---------------------------------------------------------------- 卡片构建

/**
 * @param {object} args
 * @param {object} args.domain          当前知识库 { id, name }
 * @param {object} args.config          配置（已归一化或未归一化都行）
 * @param {Array}  args.scenarioStats   app.scenarioStats（snake_case）
 * @param {Array}  args.leaderboardRows db.leaderboardAll()（驼峰）
 * @param {Array}  args.techniques      app.techniques
 * @param {Map}    args.tagsById        app.tagsById
 * @param {object} args.snapshot        loadSnapshot() 的结果
 */
export function buildAnkiModel({
  domain,
  config,
  scenarioStats = [],
  leaderboardRows = [],
  techniques = [],
  parts = [],
  techniquesById = null,
  tagsById = new Map(),
  snapshot = null,
} = {}) {
  const cfg = normalizeConfig(config, domain?.name)
  const techById = techniquesById || new Map((techniques || []).map((t) => [t.id, t]))
  const activeTechniques = (techniques || []).filter((t) => t.is_active !== false)
  const today = todayIso()
  // 「上一任」的截止日 = 上次导出那天（不是今天，否则每天都会让卡片指纹变化）
  const sinceDate = snapshot?.at ? String(snapshot.at).slice(0, 10) : today

  const labelOf = (key) => {
    const stat = (scenarioStats || []).find((s) => s.scenario_key === key)
    return scenarioLabel(stat?.tag_ids || key.split('+'), tagsById, { fallback: key })
  }

  // 只有还在用的技巧能进记忆卡：归档技巧留在榜上只是历史，
  // 一旦让它混进排名，亚军 / 唯一答案 / 「第二名积分」都会拿它当答案。
  const activeIds = new Set(activeTechniques.map((t) => t.id))

  // 场景 → 排名行（只留真打过场的，且只留在役技巧）
  const sceneIdx = new Map()
  for (const row of leaderboardRows || []) {
    if (!row?.scenarioKey || !(row.battles > 0)) continue
    if (!activeIds.has(row.techniqueId)) continue
    if (!sceneIdx.has(row.scenarioKey)) sceneIdx.set(row.scenarioKey, [])
    sceneIdx.get(row.scenarioKey).push(row)
  }
  for (const [key, rows] of sceneIdx) sceneIdx.set(key, sortRows(rows))

  /** 属于这个场景的技巧（不看有没有打过对）—— 用来判断「这里到底有几个答案」 */
  const candidatesOf = (tagIds) =>
    activeTechniques.filter((t) => techniqueBelongsToScenario(t, tagIds, parts, techById))

  const scenes = []
  const skipped = { single: 0, noVersus: 0, threshold: 0 }
  for (const stat of scenarioStats || []) {
    const key = stat?.scenario_key
    if (!key) continue
    const battles = Number(stat.battles) || 0
    const tagIds = stat.tag_ids || key.split('+')
    const rows = sceneIdx.get(key) || []
    const candidates = candidatesOf(tagIds)
    // 场景的「对手盘」= 属于这个场景的技巧 ∪ 在这里真打过的技巧（标签改过时榜上可能多出历史行）。
    // rows 已剔除归档，所以这里数到的都是还在用的。
    const fought = new Set(rows.map((r) => r.techniqueId))
    const contenders = new Set([...candidates.map((t) => t.id), ...fought]).size

    // 只有一个技巧：它天然就是这个场景的答案，不受「打满 N 场」门槛约束
    if (contenders === 1) {
      if (!cfg.singleTechniqueCards) {
        skipped.single += 1
        continue
      }
    } else {
      // 没有真比过就不硬选冠军：场景里至少两条技巧各自上过场，才算有对比
      if (cfg.requireVersus && fought.size < 2) {
        skipped.noVersus += 1
        continue
      }
      if (battles < cfg.minBattles) {
        skipped.threshold += 1
        continue
      }
    }

    const unique = contenders === 1
    // rows 里已经没有归档技巧了：冠军 = 在役里的最高分，没有战绩才回落到唯一候选
    const championRow = rows[0] || null
    const solo = unique ? candidates[0] || null : null
    if (!championRow && !solo) continue
    const champion = championRow || {
      scenarioKey: key,
      techniqueId: solo.id,
      techniqueName: solo.name,
      techniqueIsActive: true,
      rating: START_RATING,
      battles: 0,
      wins: 0,
      losses: 0,
      winRate: 0,
      bestRating: START_RATING,
    }
    const runnerUp = unique ? null : rows[1] || null
    const prevId = snapshot?.champions?.[key] || null
    const justSwapped = Boolean(prevId) && prevId !== champion.techniqueId
    // 上一任要跨多次导出保留：上次换王时记下的人，继续留在卡上做对照；
    // 如果他又夺回来了（等于现任），就不展示，免得写成「上一任：自己」。
    const storedPrev = snapshot?.predecessors?.[key] || null
    let prevInfo = storedPrev?.id ? { id: storedPrev.id, since: storedPrev.since || sinceDate } : null
    if (!prevInfo && justSwapped) prevInfo = { id: prevId, since: sinceDate }
    if (prevInfo && prevInfo.id === champion.techniqueId) prevInfo = null
    scenes.push({
      key,
      label: labelOf(key),
      tagIds,
      unique,
      battles,
      rows,
      champion,
      runnerUp,
      prevId: prevInfo?.id || null,
      prevSince: prevInfo?.since || null,
      swapped: Boolean(prevInfo),
      changed: snapshot ? prevId !== champion.techniqueId : true,
      runnerChanged: snapshot ? (snapshot.runnerUps?.[key] || null) !== (runnerUp?.techniqueId || null) : true,
    })
  }
  scenes.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'))

  // 还没打过一场的知识库：没有场景就没有卡，等于背不了。
  // 这时按技巧自己标注的适用标签补「唯一答案」场景；同一个组合有多条技巧的，
  // 仍等真打过再选冠军（和打过的库同一套规则）。
  if (!scenes.length && cfg.singleTechniqueCards) {
    const combosOf = (tech) => {
      const byGrp = new Map()
      for (const id of tech.expected_tags || []) {
        const tag = tagsById.get(id)
        if (!tag) continue
        const grp = tag.grp || '其他'
        if (!byGrp.has(grp)) byGrp.set(grp, [])
        byGrp.get(grp).push(id)
      }
      let acc = [[]]
      for (const ids of byGrp.values()) {
        const next = []
        for (const prefix of acc) for (const id of ids) next.push([...prefix, id])
        acc = next
      }
      return acc
    }

    const seen = new Set()
    for (const tech of activeTechniques) {
      for (const tagIds of combosOf(tech)) {
        const key = [...tagIds].sort().join('+')
        if (seen.has(key)) continue
        const owners = activeTechniques.filter((t) =>
          techniqueBelongsToScenario(t, tagIds, parts, techById),
        )
        if (owners.length !== 1) continue
        seen.add(key)
        scenes.push({
          key,
          label: labelOf(key),
          tagIds,
          unique: true,
          battles: 0,
          rows: [],
          champion: {
            scenarioKey: key,
            techniqueId: tech.id,
            techniqueName: tech.name,
            techniqueIsActive: true,
            rating: START_RATING,
            battles: 0,
            wins: 0,
            losses: 0,
            winRate: 0,
            bestRating: START_RATING,
          },
          runnerUp: null,
          prevId: null,
          prevSince: null,
          swapped: false,
          changed: true,
          runnerChanged: true,
        })
      }
    }
    scenes.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'))
  }

  const cards = []
  const push = (card) => cards.push({ tags: ['skill-arena'], ...card })

  const prevNameOf = (prevId) => techById.get(prevId)?.name || '（已删除的技巧）'

  for (const scene of scenes) {
    const { champion, runnerUp, label } = scene
    const champTech = techById.get(champion.techniqueId) || null
    const showPrev = scene.swapped && cfg.kingChange !== 'none'
    const prevBlock = showPrev
      ? `<br><br><b>上一任：</b>${esc(prevNameOf(scene.prevId))}（截至 ${scene.prevSince}）`
      : ''

    if (cfg.scenarioCards) {
      const recordText =
        cfg.showRecord && champion.battles > 0
          ? `${champion.battles} 场 · 胜率 ${pct(champion.winRate)} · 积分 ${champion.rating}${
              runnerUp ? `（第二名 ${runnerUp.rating}）` : ''
            }`
          : ''
      const why = whyWin(
        champion,
        scene.rows,
        label,
        scene.tagIds,
        tagsById,
        champTech,
        Boolean(recordText),
      )
      // 战绩和「标签更对题」是佐证，不是要背的答案：收进折叠块，卡片正文只留答案 + 怎么做
      const evidence =
        recordText || why
          ? `<details><summary>为什么是它</summary>${
              recordText ? `<i>${esc(recordText)}</i>` : ''
            }${why ? `<br>${esc(why)}` : ''}</details>`
          : ''
      const body = [
        `<b>${scene.unique ? '唯一答案：' : '冠军：'}</b>${esc(champion.techniqueName)}`,
        champTech?.detail?.trim() ? `<br><br><b>怎么做：</b><br>${stepsHtml(champTech.detail)}` : '',
        champTech?.source ? `<br><br><b>来源：</b>${esc(champTech.source)}` : '',
        cfg.images ? imageHtml(champTech?.image_url) : '',
        prevBlock,
        evidence ? `<br><br>${evidence}` : '',
      ]
        .filter(Boolean)
        .join('')
      push({
        key: `scenario|${scene.key}`,
        kind: 'scenario',
        role: 'champion',
        sceneKey: scene.key,
        sceneLabel: label,
        techniqueId: champion.techniqueId,
        front: `<b>场景：</b>${esc(label)}<br><br>这种时候，先做什么？`,
        back: body,
        tags: ['skill-arena', '场景卡', ...(scene.unique ? ['唯一答案'] : [])],
        changed: scene.changed,
      })
    }

    if (cfg.scenarioCards && cfg.perScenario === 2 && runnerUp) {
      const runnerTech = techById.get(runnerUp.techniqueId) || null
      push({
        key: `scenario-backup|${scene.key}`,
        kind: 'scenario',
        role: 'runnerUp',
        sceneKey: scene.key,
        sceneLabel: label,
        techniqueId: runnerUp.techniqueId,
        front: `<b>场景：</b>${esc(label)}<br><br>如果首选不好用，第二选择是什么？`,
        back: [
          `<b>备选：</b>${esc(runnerUp.techniqueName)}`,
          cfg.showRecord
            ? `<br><i>${runnerUp.battles} 场 · 胜率 ${pct(runnerUp.winRate)} · 积分 ${runnerUp.rating}</i>`
            : '',
          `<br><br>${esc(`它在这个场景排在冠军之后：${runnerUp.battles} 场、胜率 ${pct(runnerUp.winRate)}。`)}`,
          `<br><br><b>怎么做：</b><br>${stepsHtml(runnerTech?.detail)}`,
          runnerTech?.source ? `<br><br><b>来源：</b>${esc(runnerTech.source)}` : '',
          cfg.images ? imageHtml(runnerTech?.image_url) : '',
        ]
          .filter(Boolean)
          .join(''),
        tags: ['skill-arena', '场景卡', '备选'],
        changed: scene.changed || scene.runnerChanged,
      })
    }

    // 亚军只有在别的场景也登顶过，才有「什么时候换它」可讲；
    // 否则这张卡对每个场景都只能写出「先用冠军，做不出来再换亚军」，等于没教东西，不出
    const strengths = runnerUp ? otherStrength(runnerUp, sceneIdx, scene.key, labelOf) : []
    if (cfg.contrastCards && strengths.length) {
      push({
        key: `contrast|${scene.key}`,
        kind: 'contrast',
        sceneKey: scene.key,
        sceneLabel: label,
        techniqueId: champion.techniqueId,
        front: `<b>场景：</b>${esc(label)}<br><br>冠军和亚军，怎么选？`,
        back: [
          `<b>冠军：</b>${esc(champion.techniqueName)}`,
          cfg.showRecord
            ? `<br><i>${champion.battles} 场 · 胜率 ${pct(champion.winRate)} · 积分 ${champion.rating}</i>`
            : '',
          `<br><br><b>亚军：</b>${esc(runnerUp.techniqueName)}`,
          cfg.showRecord
            ? `<br><i>${runnerUp.battles} 场 · 胜率 ${pct(runnerUp.winRate)} · 积分 ${runnerUp.rating}</i>`
            : '',
          `<br>它更擅长：${esc(strengths.join('、'))}`,
          `<br><br><b>怎么选：</b>${esc(
            `默认用「${champion.techniqueName}」；碰到「${strengths[0]}」这类情况，再换「${runnerUp.techniqueName}」。`,
          )}`,
        ]
          .filter(Boolean)
          .join(''),
        tags: ['skill-arena', '辨析卡'],
        changed: scene.changed || scene.runnerChanged,
      })
    }

    if (cfg.kingChange === 'history' && scene.swapped) {
      const prevTech = techById.get(scene.prevId)
      push({
        key: `history|${scene.key}`,
        kind: 'history',
        sceneKey: scene.key,
        sceneLabel: label,
        techniqueId: scene.prevId,
        front: `<b>场景：</b>${esc(label)}<br><br>上一任冠军是谁？`,
        back: [
          `<b>上一任：</b>${esc(prevNameOf(scene.prevId))}`,
          `<br>它在 ${scene.prevSince} 被「${esc(champion.techniqueName)}」取代。`,
          `<br><br><b>它当时怎么做：</b><br>${stepsHtml(prevTech?.detail)}`,
          prevTech?.source ? `<br><br><b>来源：</b>${esc(prevTech.source)}` : '',
        ]
          .filter(Boolean)
          .join(''),
        tags: ['skill-arena', '历史卡'],
        changed: scene.changed,
      })
    }

    if (cfg.kingChange === 'tagSuspend' && scene.swapped) {
      const prevTech = techById.get(scene.prevId)
      push({
        key: `retired|${scene.key}|${scene.prevId}`,
        kind: 'retired',
        sceneKey: scene.key,
        sceneLabel: label,
        techniqueId: scene.prevId,
        front: `<b>旧冠军：</b>${esc(prevNameOf(scene.prevId))}<br>场景：${esc(label)}`,
        back: [
          `<b>已退位：</b>${scene.prevSince} 起，这个场景的冠军是「${esc(champion.techniqueName)}」。`,
          `<br><br><b>它是什么：</b><br>${stepsHtml(prevTech?.detail)}`,
          prevTech?.source ? `<br><br><b>来源：</b>${esc(prevTech.source)}` : '',
          '<br><br><i>这张卡只作对照。直连 Anki 时会自动打上「退位」标签并暂停。</i>',
        ]
          .filter(Boolean)
          .join(''),
        tags: ['skill-arena', '退位'],
        changed: scene.changed,
      })
    }
  }

  // 技巧卡：只为「至少在一个入选场景里登顶过」的技巧出卡
  if (cfg.techniqueCards) {
    const champScenes = new Map()
    for (const scene of scenes) {
      const tid = scene.champion.techniqueId
      if (!champScenes.has(tid)) champScenes.set(tid, [])
      champScenes.get(tid).push(scene)
    }
    for (const [tid, list] of champScenes) {
      const tech = techById.get(tid)
      if (!tech) continue
      const sceneNames = list.map((s) => s.label)
      const changed = list.some((s) => s.changed)
      push({
        key: `technique|${tid}`,
        kind: 'technique',
        sceneKey: list[0].key,
        sceneLabel: sceneNames.join('、'),
        techniqueId: tid,
        front: `<b>技巧：</b>${esc(tech.name)}<br><br>是什么？什么时候用？`,
        back: [
          `<b>定义：</b>${esc(tech.detail || '还没写做法。')}`,
          `<br><br><b>它登顶过的场景：</b>${esc(sceneNames.join('、'))}`,
          `<br><br><b>怎么做：</b><br>${stepsHtml(tech.detail)}`,
          tech.source ? `<br><br><b>来源：</b>${esc(tech.source)}` : '',
          cfg.images ? imageHtml(tech.image_url) : '',
        ]
          .filter(Boolean)
          .join(''),
        tags: ['skill-arena', '技巧卡'],
        changed,
      })
    }
  }

  // 卡片指纹决定「有没有变化」：新卡 / 改了做法 / 换了王 / 改了显示项都会变；
  // 旧版本快照没有 cards 字段时，保留按场景冠军判断的兜底逻辑。
  for (const card of cards) {
    card.sig = cardSignature(card)
    if (!snapshot) card.changed = true
    else if (snapshot.cards && typeof snapshot.cards === 'object') {
      card.changed = snapshot.cards[card.key] !== card.sig
    }
  }

  const kindOrder = { scenario: 0, contrast: 1, history: 2, technique: 3, retired: 4 }
  cards.sort(
    (a, b) =>
      (kindOrder[a.kind] ?? 9) - (kindOrder[b.kind] ?? 9) ||
      String(a.sceneLabel).localeCompare(String(b.sceneLabel), 'zh-Hans-CN'),
  )

  const exportCards = cfg.scope === 'changed' ? cards.filter((c) => c.changed) : cards
  const byKind = cards.reduce((acc, c) => {
    acc[c.kind] = (acc[c.kind] || 0) + 1
    return acc
  }, {})

  return {
    config: cfg,
    scenes,
    cards,
    exportCards,
    summary: {
      totalScenes: (scenarioStats || []).filter((s) => s?.scenario_key).length,
      eligibleScenes: scenes.length,
      cardCount: cards.length,
      exportCount: exportCards.length,
      byKind,
      changedScenes: scenes.filter((s) => s.changed).length,
      changedCards: cards.filter((c) => c.changed).length,
      swappedScenes: scenes.filter((s) => s.swapped).length,
      missingRunnerUp: scenes.filter((s) => !s.runnerUp).length,
      firstExport: !snapshot,
      skipped,
      uniqueScenes: scenes.filter((s) => s.unique).length,
    },
    lastExportAt: snapshot?.at || null,
  }
}

/** 导出后的快照：记全部入选场景的冠军/亚军，而不是只记这一次导出的那些 */
export function snapshotOf(model) {
  const champions = {}
  const runnerUps = {}
  const predecessors = {}
  const cards = {}
  for (const scene of model?.scenes || []) {
    champions[scene.key] = scene.champion.techniqueId
    runnerUps[scene.key] = scene.runnerUp?.techniqueId || null
    if (scene.prevId) predecessors[scene.key] = { id: scene.prevId, since: scene.prevSince }
  }
  for (const card of model?.cards || []) {
    cards[card.key] = card.sig
  }
  return { champions, runnerUps, predecessors, cards }
}

// ---------------------------------------------------------------- 文本导入格式

/** 字段里不能有 tab / 换行（Anki 按行切分），换行统一转 <br> */
function cleanField(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, '<br>')
    .replace(/\t/g, ' ')
    .trim()
}

/**
 * Anki 文本导入文件：UTF-8、tab 分隔、HTML 字段、Front/Back + 标签列。
 * 头部四行是 Anki 认的指令；导入时选「更新已有笔记」，同一正面会覆盖而不是新建。
 */
export function serializeAnkiText(cards, { deckName } = {}) {
  const deck = String(deckName || '').trim() || '技巧竞技场::默认'
  const lines = ['#separator:tab', '#html:true', `#deck:${deck}`, '#tags column:3']
  for (const card of cards || []) {
    lines.push(
      [cleanField(card.front), cleanField(card.back), cleanField((card.tags || []).join(' '))].join('\t'),
    )
  }
  return `${lines.join('\n')}\n`
}

/** 文件名：知识库 id 里只留安全字符，Anki 导入不看文件名 */
export function ankiFileName(domainId, date = todayIso()) {
  const slug = String(domainId || 'domain').replace(/[^a-zA-Z0-9_-]+/g, '-')
  return `skill-arena-anki-${slug}-${date}.txt`
}

// ---------------------------------------------------------------- AnkiConnect

async function invoke(action, params = {}, { timeout = 8000 } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    const res = await fetch(ANKI_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, version: 6, params }),
      signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`AnkiConnect 返回 HTTP ${res.status}`)
    const data = await res.json()
    if (data?.error) throw new Error(String(data.error))
    return data?.result
  } catch (err) {
    if (err?.name === 'AbortError') throw new Error('连接 Anki 超时', { cause: err })
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/** 探活：本机装了 AnkiConnect 且 Anki 在跑才返回 true，否则静默 false */
export async function probeAnki() {
  try {
    const version = await invoke('version', {}, { timeout: 1500 })
    return typeof version === 'number' || Boolean(version)
  } catch {
    return false
  }
}

/** 失败时给一段能直接照做的说明（不暴露任何 key） */
export function ankiConnectHelp(origin) {
  const site = origin || (typeof window !== 'undefined' ? window.location.origin : '本站')
  return [
    '连不上本机 Anki。按顺序检查：',
    '1. Anki 正在运行，并装了 AnkiConnect 插件（工具 → 插件 → 获取插件，代码 2055492159）。',
    `2. AnkiConnect 配置里的 webCorsOriginList 加上 ${site}（或填 "*"），保存后重启 Anki。`,
    '3. 浏览器没有拦截对 127.0.0.1 的请求（部分浏览器 / 公司网络会拦）。',
    '实在不行就直接用「下载导入文件」，效果一样。',
  ].join('\n')
}

function escQuery(text) {
  return String(text || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * 直连写入：createDeck → 按正面匹配已有笔记 → updateNoteFields / addNote。
 * 换王策略为「旧卡打标并暂停」时，退位卡写完会 addTags + suspend。
 * @returns {Promise<{added:number, updated:number, suspended:number}>}
 */
export async function writeToAnki({ cards = [], deckName, suspendRetired = false } = {}) {
  const deck = String(deckName || '').trim()
  if (!deck) throw new Error('先填一个卡组名')

  const models = (await invoke('modelNames')) || []
  const modelName =
    models.find((m) => /^(basic|基础)$/i.test(m)) || models.find((m) => /basic/i.test(m)) || models[0]
  if (!modelName) throw new Error('Anki 里没有可用的笔记类型，请先新建一个「基础」类型')

  const fieldNames = (await invoke('modelFieldNames', { modelName })) || []
  const frontField = fieldNames.find((f) => /^front$/i.test(f)) || fieldNames[0]
  const backField = fieldNames.find((f) => /^back$/i.test(f)) || fieldNames[1] || fieldNames[0]
  if (!frontField || !backField) throw new Error(`笔记类型「${modelName}」没有可写字段`)

  await invoke('createDeck', { deck })

  const existingIds = (await invoke('findNotes', { query: `deck:"${escQuery(deck)}"` })) || []
  const infoList = existingIds.length
    ? (await invoke('notesInfo', { notes: existingIds })) || []
    : []
  const noteByFront = new Map()
  for (const info of infoList) {
    const value = info?.fields?.[frontField]?.value
    if (value != null) noteByFront.set(String(value).trim(), info.noteId)
  }

  let added = 0
  let updated = 0
  let suspended = 0
  for (const card of cards) {
    const fields = { [frontField]: card.front, [backField]: card.back }
    const tags = (card.tags || []).join(' ')
    const foundId = noteByFront.get(String(card.front).trim())
    let noteId = foundId
    if (foundId) {
      await invoke('updateNoteFields', { note: { id: foundId, fields } })
      if (tags) await invoke('addTags', { notes: [foundId], tags })
      updated += 1
    } else {
      noteId = await invoke('addNote', {
        note: {
          deckName: deck,
          modelName,
          fields,
          tags: card.tags || [],
          options: { allowDuplicate: false },
        },
      })
      added += 1
    }
    if (suspendRetired && card.kind === 'retired' && noteId) {
      const cardIds = (await invoke('findCards', { query: `nid:${noteId}` })) || []
      if (cardIds.length) {
        await invoke('suspend', { cards: cardIds })
        suspended += 1
      }
    }
  }
  return { added, updated, suspended }
}
