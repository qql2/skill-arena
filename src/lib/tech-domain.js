/**
 * 技巧域纯函数 —— 标签/场景的取数与格式化
 * 从原 components/ui.jsx 拆出：这里不依赖 React，只做数据变换
 */

import { scenarioKeyOf } from '../db/normalize.js'

export function labelsOf(tagIds, tagsById) {
  const tags = (tagIds || []).map((id) => tagsById.get(id)).filter(Boolean)
  tags.sort((a, b) => (a.sort_order ?? 100) - (b.sort_order ?? 100))
  return tags.length ? tags.map((t) => t.label).join(' · ') : '（未知场景）'
}

/** 技巧的「预计适用场景」标签名数组（按 sort_order 排序；无则空数组） */
export function expectedLabelsOf(t, tagsById) {
  return (t?.expected_tags || [])
    .map((id) => tagsById?.get(id))
    .filter(Boolean)
    .sort((a, b) => (a.sort_order ?? 100) - (b.sort_order ?? 100))
    .map((tag) => tag.label)
}

/**
 * 维度化的「预计适用」展示：同组标签用顿号（或：任一命中即可），组间用间隔号（且：各维度都要过）。
 * 例：手别:{正手,反手} × 球性:{拉下旋} → 「正手、反手 · 拉下旋」。
 */
export function dimExpectedOf(t, tagsById) {
  const tags = (t?.expected_tags || [])
    .map((id) => tagsById?.get(id))
    .filter(Boolean)
  if (!tags.length) return ''
  const byGrp = new Map()
  for (const tag of tags) {
    const grp = tag.grp || '其他'
    if (!byGrp.has(grp)) byGrp.set(grp, [])
    byGrp.get(grp).push(tag)
  }
  return [...byGrp.values()]
    .map((list) => ({
      minOrder: Math.min(...list.map((x) => x.sort_order ?? 100)),
      text: list
        .sort((a, b) => (a.sort_order ?? 100) - (b.sort_order ?? 100))
        .map((x) => x.label)
        .join('、'),
    }))
    .sort((a, b) => a.minOrder - b.minOrder)
    .map((g) => g.text)
    .join(' · ')
}

/** 标签 id → 搜索词（显示名 + 别名）。别名只参与搜索匹配，不参与界面展示 */
function searchWordsOfTags(tagIds, tagsById) {
  const words = []
  for (const id of tagIds || []) {
    const tag = tagsById?.get(id)
    if (!tag) continue
    words.push(tag.label, ...(tag.aliases || []))
  }
  return words
}

/** 技巧「预计适用」的搜索词（含别名） */
export function expectedSearchWordsOf(t, tagsById) {
  return searchWordsOfTags(t?.expected_tags, tagsById)
}

/** 技巧在哪些场景存在过积分 → 这些场景标签的搜索词数组 */
export function scenarioLabelsOf(techId, techScenarioTags, tagsById) {
  const ids = techScenarioTags?.get(techId)
  if (!ids?.size) return []
  return searchWordsOfTags([...ids], tagsById)
}

/**
 * 技巧的「已应用场景」列表：[{text, battles, wins, losses}]，battles 降序（store 已排好）。
 */
export function battleScenariosOf(techId, techScenarios, tagsById) {
  const list = techScenarios?.get(techId)
  if (!list?.length) return []
  return list
    .map(({ key, battles, wins, losses }) => {
      const tags = String(key || '')
        .split('+')
        .map((id) => tagsById?.get(id))
        .filter(Boolean)
        .sort((a, b) => (a.sort_order ?? 100) - (b.sort_order ?? 100))
      if (!tags.length) return null
      return { key, text: tags.map((x) => x.label).join(' · '), battles, wins, losses }
    })
    .filter(Boolean)
}

/**
 * 组合追根溯源：把一条技巧的成分递归展开到「叶子技巧」。
 * 存储仍是直接子级，展示时若子级也是组合技则展开为它的成分。visited 防环。
 */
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

/**
 * 技巧的「适用标签」集合：expected_tags ∪ 组合成分（递归到叶子）的 expected_tags。
 * 组合技巧是成分的合称，存储的 expected_tags 可能落后于成分编辑；
 * 叶子展开直接复用 expandToLeaves，不另写一套递归。
 */
export function applicableTagIdsOf(technique, parts, techniquesById) {
  const out = new Set(technique?.expected_tags || [])
  if (!parts?.length || !techniquesById) return out
  for (const leafId of expandToLeaves(technique.id, parts, techniquesById)) {
    const leaf = techniquesById.get(leafId)
    for (const id of leaf?.expected_tags || []) out.add(id)
  }
  return out
}

/**
 * 「技巧是否属于该场景」—— 全站唯一判据（2026-11-29 用户裁定）。
 * 语义：场景的每个标签都出现在技巧的适用标签里（场景 ⊆ 适用标签）。
 * 技巧多挂场景之外的标签不算出局；旧 matchesScenario 的「悬空出局」已废弃。
 */
export function techniqueBelongsToScenario(technique, scenarioTagIds, parts, techniquesById) {
  const wanted = (scenarioTagIds || []).filter(Boolean)
  if (!wanted.length) return false
  const applicable = applicableTagIdsOf(technique, parts, techniquesById)
  return wanted.every((id) => applicable.has(id))
}

/**
 * 「技巧是否出现在该场景」—— 选择器与排行榜共同的并集判据（2026-11-29 用户裁定）。
 *
 * 属于该场景：techniqueBelongsToScenario（场景 ⊆ 适用标签）；
 * 或 在该场景真的打过对：ratings 里有该精确场景键（scenarioKeyOf(scenarioTagIds)）的历史行。
 *
 * 后者是历史事实（早期数据、标签后来改过），不能因为现在的标签不匹配就被筛掉，
 * 否则排行榜的数据行里有它、选择器里选不到它 —— 又变成「榜上有、库里没有」。
 * 只并这一条，别的一概不放宽（归档 / 搜索 / 排序不在这里管）。
 *
 * playedKeys：该技巧打过的场景键集合（Set<scenarioKey>，来自 ratings.scenarios）。
 */
export function techniqueInScenario(technique, scenarioTagIds, parts, techniquesById, playedKeys) {
  const wanted = (scenarioTagIds || []).filter(Boolean)
  if (!wanted.length) return false
  if (techniqueBelongsToScenario(technique, wanted, parts, techniquesById)) return true
  return Boolean(playedKeys?.has(scenarioKeyOf(wanted)))
}

/** 技巧列表通用排序：key 为 'default' 返回原序 */
export function sortTechniques(rows, key, statsMap) {
  if (!key || key === 'default') return rows
  const list = [...rows]
  if (key === 'smart' && statsMap) {
    const r = (x) => statsMap.get(x.id)?.overall_rating ?? statsMap.get(x.id)?.rating ?? -Infinity
    list.sort((a, b) => r(b) - r(a))
    return list
  }
  if (key === 'name') list.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'))
  else if (key === 'recent')
    list.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
  else if (key === 'rating' || key === 'smart') {
    const r = (x) => statsMap?.get(x.id)?.overall_rating ?? statsMap?.get(x.id)?.rating ?? -Infinity
    list.sort((a, b) => r(b) - r(a))
  } else if (key === 'battles')
    list.sort((a, b) => (statsMap?.get(b.id)?.battles ?? -1) - (statsMap?.get(a.id)?.battles ?? -1))
  return list
}

/** 所有技巧列表统一的排序维度 */
export const SORT_OPTIONS = {
  full: [
    { id: 'default', label: '默认' },
    { id: 'smart', label: '智能' },
    { id: 'name', label: '名称' },
    { id: 'recent', label: '最近添加' },
    { id: 'rating', label: '积分' },
    { id: 'battles', label: '场次' },
  ],
  basic: [
    { id: 'smart', label: '智能' },
    { id: 'name', label: '名称' },
    { id: 'recent', label: '最近添加' },
    { id: 'rating', label: '积分' },
    { id: 'battles', label: '场次' },
  ],
}
