/**
 * 模糊搜索：按空格拆成多个词，每个词都必须命中（词间是 AND）。
 * 单词命中 = 连续子串 或 字符按序出现的子序列（如「反手拉下」命中「反手拉下旋后拉冲」）。
 */
export function fuzzyMatch(query, text) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const t = text.toLowerCase()
  return words.every((w) => t.includes(w) || isSubsequence(w, t))
}

function isSubsequence(s, t) {
  let i = 0
  for (let j = 0; j < t.length && i < s.length; j++) {
    if (t[j] === s[i]) i++
  }
  return i === s.length
}

/**
 * 技巧搜索统一匹配器（与 fuzzyMatch 同一套分词与 AND 语义，另加两个场景来源）。
 * 每个关键词命中 = 任一通道成立：
 *   1. 全字段文本（调用方拼接，子串/子序列模糊）
 *   2. 预计适用来源：expectedLabels(t) 任一标签 label 包含该词
 *   3. 实战来源：scenarioLabels(t)（该技巧在哪些场景存在过积分）任一标签 label 包含该词
 * 标签包含语义（用户约束）：label.includes(word) 即命中——「旋转」命中
 * 「反手+旋转」「正手+旋转」场景里的旋转标签；多关键词间取交集（AND）。
 */
export function techniqueMatcher(query, { fields, expectedLabels, scenarioLabels }) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return () => true
  return (t) => {
    const text = (fields(t) || '').toLowerCase()
    const expected = expectedLabels(t) || []
    const used = scenarioLabels(t) || []
    return words.every((w) => {
      if (text.includes(w) || isSubsequence(w, text)) return true
      if (expected.some((label) => label.toLowerCase().includes(w))) return true
      if (used.some((label) => label.toLowerCase().includes(w))) return true
      return false
    })
  }
}
