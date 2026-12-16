/**
 * 场景标签搜索：把连写的中文串切成标签（含别名）
 * ---------------------------------------------------------------------------
 * 用户输入「反手拉下旋」→ 命中「反手」「拉下旋」两个标签。
 * 用户给「拉下旋」配了别名「起下旋」后，输入「反手起下旋」同样命中这两个标签。
 * 用户输入「正手机会球」→ 命中「正手」+ 所有「机会球」相关的标签（含子串命中）。
 *
 * 四步（都是「候选命中」：任一片段命中就进候选，不要求一条标签命中全部输入词）：
 *   1. 切词：空白是词边界，只用于分词，不参与匹配（「正手 拉下旋」= 两个词）。
 *   2. 分片：每个词用 DP 在词表上求「覆盖字符最多、标签数最少」的切分；
 *      没被词覆盖的连续字符是「残片」——「正手机会球」= 正手（整词）+ 机会球（残片）。
 *      「机会球」不是标签名，但作为残片仍要和「弱旋转机会球」「机会球强攻」比对。
 *   3. 命中：整词按 整词 > 词首 > 子串 比；残片按 词首 > 子串 比（长度 < 2 的残片只在
 *      单字查询时参与，避免把一个碎片字当关键词）。
 *   4. 排序：整词/词首命中排在子串命中之前，同档保持标签原顺序。
 *
 * 只用标签词表，不引入分词库：域内标签数量在几十到几百，O(词长 × 词表) 足够快。
 */

/** 归一化：小写 + 去掉所有空白（空格是分隔符，不参与匹配） */
export function normalizeTagQuery(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\s+/g, '')
}

/** 词表：每个标签产出「显示名 + 全部别名」，长词在前（DP 同位置优先试长词） */
export function buildTagLexicon(tags) {
  const entries = []
  for (const tag of tags || []) {
    for (const word of [tag.label, ...(tag.aliases || [])]) {
      const norm = normalizeTagQuery(word)
      if (!norm) continue
      entries.push({ tagId: tag.id, word: String(word).trim(), norm })
    }
  }
  return entries.sort((a, b) => b.norm.length - a.norm.length)
}

// 命中档次：越小越靠前
const RANK_EXACT = 0 // 整词：标签名/别名就是这一段
const RANK_HEAD = 1 // 词首：标签以这一段开头（或这一段里出现了整词）
const RANK_SUB = 2 // 子串：标签中间含这一段

/** DP 状态比较：先max覆盖字符数，再min标签数，最后优先长词 */
function betterPath(a, b) {
  if (!b) return true
  if (a.covered !== b.covered) return a.covered > b.covered
  if (a.count !== b.count) return a.count < b.count
  return a.lastLen > b.lastLen
}

/**
 * 单个词 → 片段序列（整词段 + 残片段）。
 * 「正手机会球」→ [word 正手, frag 机会球]
 */
function segmentTerm(term, lexicon) {
  const n = term.length
  const best = new Array(n + 1).fill(null)
  best[0] = { covered: 0, count: 0, lastLen: 0, picks: [] }

  for (let i = 0; i < n; i += 1) {
    const cur = best[i]
    if (!cur) continue
    // 不匹配这个字（留给残片）
    const skip = { covered: cur.covered, count: cur.count, lastLen: 0, picks: cur.picks }
    if (betterPath(skip, best[i + 1])) best[i + 1] = skip
    for (const entry of lexicon) {
      if (!term.startsWith(entry.norm, i)) continue
      const end = i + entry.norm.length
      const cand = {
        covered: cur.covered + entry.norm.length,
        count: cur.count + 1,
        lastLen: entry.norm.length,
        picks: [...cur.picks, { entry, start: i, end }],
      }
      if (betterPath(cand, best[end])) best[end] = cand
    }
  }

  const path = best[n] || { covered: 0, picks: [] }
  const pickByStart = new Map(path.picks.map((p) => [p.start, p]))
  const pieces = []
  let cursor = 0
  while (cursor < n) {
    const pick = pickByStart.get(cursor)
    if (pick) {
      pieces.push({ type: 'word', text: term.slice(pick.start, pick.end), entry: pick.entry })
      cursor = pick.end
      continue
    }
    let end = cursor
    while (end < n && !pickByStart.has(end)) end += 1
    pieces.push({ type: 'frag', text: term.slice(cursor, end) })
    cursor = end
  }
  return { covered: path.covered === n, pieces }
}

/** 单个片段 → 命中档次（null 表示不命中） */
function matchRank(norm, piece, minFragLen) {
  if (norm === piece.text) return RANK_EXACT
  if (norm.startsWith(piece.text)) return RANK_HEAD
  if (piece.type === 'word') {
    if (norm.includes(piece.text)) return RANK_SUB
    // 查询里出现了整词（DP 之外的兜底，例如残片里裹着别名）
    if (piece.text.includes(norm) && norm.length >= 2) return RANK_HEAD
    return null
  }
  // 残片：只做「标签含残片」，太短的残片不当关键词
  if (piece.text.length >= minFragLen && norm.includes(piece.text)) return RANK_SUB
  if (piece.text.includes(norm) && norm.length >= 2) return RANK_HEAD
  return null
}

/**
 * 匹配查询 → 命中的标签集合。
 * @returns {{
 *   query: string, covered: boolean,
 *   ids: string[], exactIds: string[], fuzzyIds: string[],
 *   hits: Map<string, string[]>,   // tagId → 命中的词（原始写法，给 UI 提示「起下旋 → 拉下旋」）
 *   matchedTags: object[],         // 按 ids 顺序的标签对象
 * }}
 */
export function matchTags(query, tags) {
  const q = normalizeTagQuery(query)
  const empty = { query: q, covered: false, ids: [], exactIds: [], fuzzyIds: [], hits: new Map(), matchedTags: [] }
  if (!q || !tags?.length) return empty

  const lexicon = buildTagLexicon(tags)
  if (!lexicon.length) return empty

  // 1. 切词（空白只是分隔符）
  const terms = String(query)
    .trim()
    .split(/\s+/)
    .map(normalizeTagQuery)
    .filter(Boolean)

  // 2. 每个词分片；单字查询放宽残片长度下限（单字仍是有效关键词）
  const pieces = []
  let covered = terms.length > 0
  for (const term of terms) {
    const segmented = segmentTerm(term, lexicon)
    if (!segmented.covered) covered = false
    const minFragLen = term.length > 1 ? 2 : 1
    for (const piece of segmented.pieces) pieces.push({ ...piece, minFragLen })
  }

  // 3. 片段级命中（取该标签最好的那一档）
  const hits = new Map()
  const scored = []
  for (const tag of tags) {
    const sources = [tag.label, ...(tag.aliases || [])]
    let bestRank = null
    let bestLen = 0
    let bestWord = ''
    for (const piece of pieces) {
      for (const word of sources) {
        const norm = normalizeTagQuery(word)
        if (!norm) continue
        const rank = matchRank(norm, piece, piece.minFragLen)
        if (rank === null) continue
        if (bestRank === null || rank < bestRank || (rank === bestRank && piece.text.length > bestLen)) {
          bestRank = rank
          bestLen = piece.text.length
          bestWord = String(word).trim()
        }
      }
    }
    if (bestRank === null) continue
    scored.push({ tag, rank: bestRank })
    hits.set(tag.id, [bestWord])
  }

  // 4. 排序：整词/词首 > 子串，同档保持标签原顺序（sort 稳定）
  scored.sort((a, b) => a.rank - b.rank)

  const ids = scored.map((s) => s.tag.id)
  const exactIds = scored.filter((s) => s.rank === RANK_EXACT).map((s) => s.tag.id)
  const fuzzyIds = scored.filter((s) => s.rank !== RANK_EXACT).map((s) => s.tag.id)
  return {
    query: q,
    covered,
    ids,
    exactIds,
    fuzzyIds,
    hits,
    matchedTags: scored.map((s) => s.tag),
  }
}