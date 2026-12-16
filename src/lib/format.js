/** 展示层小工具 */

export function pad(n) {
  return String(n).padStart(2, '0')
}

/** '2026-09-16' → '09-16'；跨年才显示年份 */
export function shortDate(value) {
  if (!value) return '—'
  const s = String(value).slice(0, 10)
  const [y, m, d] = s.split('-')
  if (!y || !m || !d) return s
  const thisYear = new Date().getFullYear()
  return Number(y) === thisYear ? `${m}-${d}` : `${y}-${m}-${d}`
}

/** 相对今天的说法：今天 / 昨天 / 3 天前 / 09-01 */
export function friendlyDate(value) {
  if (!value) return '—'
  const s = String(value).slice(0, 10)
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const target = new Date(`${s}T00:00:00`)
  if (Number.isNaN(target.getTime())) return s
  const days = Math.round((today - target) / 86400000)
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  if (days === 2) return '前天'
  if (days > 0 && days < 30) return `${days} 天前`
  return shortDate(s)
}

export function todayIso() {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 0.6364 → '64%' */
export function percent(x, digits = 0) {
  const n = Number(x)
  if (!Number.isFinite(n)) return '—'
  return `${(n * 100).toFixed(digits)}%`
}

export const RESULT_TEXT = { success: '成功', failure: '失败' }

export function resultText(r) {
  return RESULT_TEXT[r] || '—'
}

/**
 * 标签组合 → 可读的场景名：['tag_a','tag_b'] → '标签A · 标签B'
 * 顺序按标签自身的 sort_order，保证同一个场景显示一致。
 */
export function scenarioLabel(tagIds, tagsById, { sep = ' · ', fallback = '（场景已失效）' } = {}) {
  const tags = (tagIds || []).map((id) => tagsById?.get(id)).filter(Boolean)
  if (!tags.length) return fallback
  tags.sort((a, b) => (a.sort_order ?? 100) - (b.sort_order ?? 100))
  return tags.map((t) => t.label).join(sep)
}

export function classNames(...list) {
  return list.filter(Boolean).join(' ')
}

/** 数字截断展示：1234 → 1.2k（排行榜上的尝试次数不会太大，主要图省地方） */
export function compactNumber(n) {
  const v = Number(n) || 0
  return v >= 10000 ? `${(v / 1000).toFixed(0)}k` : String(v)
}
/** 排序值用短日期：今天 / 昨天 / 10月2日（明确到天，核对排序用） */
export function dateShort(value) {
  if (!value) return ''
  const s = String(value).slice(0, 10)
  const target = new Date(`${s}T00:00:00`)
  if (Number.isNaN(target.getTime())) return s
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const days = Math.round((today - target) / 86400000)
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  return `${target.getMonth() + 1}月${target.getDate()}日`
}
