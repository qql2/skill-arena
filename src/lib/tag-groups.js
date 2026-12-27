/**
 * 标签分组选项：场景管理页和技巧表单共用同一份口径。
 * 计数只用来显示「N 个标签」，不改变标签本身的数据。
 */
export function tagGroupsOf(tags) {
  const groups = new Map()
  for (const t of tags || []) {
    const grp = t.grp || '其他'
    const entry = groups.get(grp) || { grp, count: 0 }
    entry.count += 1
    groups.set(grp, entry)
  }
  return [...groups.values()].sort(
    (a, b) =>
      b.count - a.count || a.grp.localeCompare(b.grp, 'zh-Hans-CN'),
  )
}
