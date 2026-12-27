/**
 * 场景标签选择面板（全站唯一）
 * ---------------------------------------------------------------------------
 * 对战页「场景」折叠面板 与 竞技场换人「场景限定」覆盖层 共用这一个组件。
 *
 * 以前两处各写一份 TagSelector 调用参数：对战页有「已选」chip 区、有常用场景一键选中、
 * 每组有「任意」；选择器那边把 showSelected/allowClear 都关掉、也没有常用场景。
 * 同一个动作在两处长得不一样（用户逐处对比后反馈）。差异收进这里，外层只负责自己的容器。
 *
 * 组件负责：已选 chip 区（单个 ×、一键清空）、常用场景快捷选、分组标签 + 搜索 + 键盘。
 * 面板开合与收起时机仍归外层：onQuickPick / onBulkSelect / onEscape 三个回调。
 */

import { useEffect, useRef, useState } from 'react'
import { ScenarioQuickPicks } from '../ui/business.jsx'
import { TagSelector } from './TagSelector.jsx'

export function ScenarioTagPicker({
  tags = [],
  tagsById,
  value = [],
  onChange,
  /** 常用场景榜（app.scenarioStats）；不传就不显示快捷选 */
  scenarioStats,
  /** 常用场景点选后的额外回调（外层据此收起面板） */
  onQuickPick,
  loading = false,
  /** 一键清空的文案：对战页「清空」、场景限定「清空限定」 */
  clearLabel = '清空',
  emptyText = '还没有标签。去「场景」页添加标签。',
  ariaLabel = '选择场景标签',
  /** 由外层递增触发：复位搜索词并回到全量候选（对战页折叠头「清除」用） */
  resetSignal = 0,
  onBulkSelect,
  onEscape,
  className,
}) {
  /** TagSelector 正在搜索时藏起「常用场景」——两排快捷入口同时出现会互相干扰 */
  const [searching, setSearching] = useState(false)
  /** 复位时让 TagSelector 重挂载，顺带清掉它内部的搜索词 */
  const [resetKey, setResetKey] = useState(0)
  const firstReset = useRef(true)

  useEffect(() => {
    // 首次挂载不算复位，否则每次打开面板都要白重挂一回
    if (firstReset.current) {
      firstReset.current = false
      return
    }
    setSearching(false)
    setResetKey((k) => k + 1)
  }, [resetSignal])

  const apply = (next) => {
    // 从「有选中」清到空：连搜索词一起复位，否则列表还停在「命中 N 个」却一个都没选
    if (!next.length && value.length) {
      setSearching(false)
      setResetKey((k) => k + 1)
    }
    onChange?.(next)
  }

  return (
    <div className={className ? `scenario-tag-picker ${className}` : 'scenario-tag-picker'}>
      {!searching && scenarioStats && scenarioStats.length > 0 && (
        <ScenarioQuickPicks
          scenarioStats={scenarioStats}
          tagsById={tagsById}
          selected={value}
          onPick={(ids) => {
            apply(ids)
            onQuickPick?.()
          }}
        />
      )}

      <TagSelector
        key={resetKey}
        tags={tags}
        value={value}
        onChange={apply}
        multiple
        anyOption
        compact
        loading={loading}
        showSelected
        allowClear
        clearLabel={clearLabel}
        onSearchChange={(q) => setSearching(Boolean(q.trim()))}
        onBulkSelect={onBulkSelect}
        onEscape={onEscape}
        ariaLabel={ariaLabel}
        emptyText={emptyText}
      />
    </div>
  )
}
