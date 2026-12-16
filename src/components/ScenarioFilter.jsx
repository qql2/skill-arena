import { useEffect, useState } from 'react'
import { Card, Button, Icon } from '../ui/index.jsx'
import { Chip } from '../ui/business.jsx'
import { ScenarioTagPicker } from './ScenarioTagPicker.jsx'

/** 稳定空集合：调用方不传技巧筛选标签时不用每次新建 Set */
const NO_TECH_TAGS = new Set()

/**
 * 场景筛选组件 - 用于多个页面中复用场景 + 技巧独立筛选逻辑
 * 移动端：标签选择器默认收起，标题栏点击展开/收起。
 *
 * 标签交互本身全部交给 ScenarioTagPicker（与竞技场「场景限定」同一个组件）：
 * 已选 chip、常用场景快捷选、分组、搜索、清空都由它负责，这里只管折叠头、技巧独立筛选、清除全部。
 */
export function ScenarioFilter({
  tags,
  tagsById,
  selected,
  techFilterTags = NO_TECH_TAGS,
  onTagToggle,
  onTechFilterTagToggle,
  onPick,
  onCleared,
  scenarioStats,
  loading = false,
}) {
  // 已生效的筛选条数：场景标签 + 技巧独立筛选标签
  const activeCount = selected.length + (techFilterTags?.size || 0)
  const [open, setOpen] = useState(selected.length === 0)
  /** 清除时通知面板一并复位搜索词 */
  const [resetSignal, setResetSignal] = useState(0)

  /** 选中集合的变化统一走「整份数组」：父级给 onPick 就直接换，只有 onTagToggle 时按差集逐项切 */
  const applySelection = (next) => {
    if (onPick) {
      onPick(next)
      return
    }
    for (const id of selected) if (!next.includes(id)) onTagToggle?.(id)
    for (const id of next) if (!selected.includes(id)) onTagToggle?.(id)
  }

  /** 清空全部筛选：场景标签 + 技巧筛选标签 + 搜索词，回到「场景 任意」 */
  const clearAll = () => {
    const count = activeCount
    if (!count) return
    applySelection([])
    for (const id of techFilterTags) onTechFilterTagToggle?.(id)
    setResetSignal((k) => k + 1)
    onCleared?.(count)
  }

  const toggleOpen = () => setOpen((v) => !v)

  // 清空选择后自动展开；首次渲染已有选中（如来自 URL）则保持收起
  useEffect(() => {
    if (selected.length === 0) setOpen(true)
  }, [selected.length])

  return (
    <Card variant="outlined">
      <div
        className="fold-head"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={toggleOpen}
        onKeyDown={(e) => {
          // 头里的「清除」自己是可聚焦控件，键盘激活不要连带折叠
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            toggleOpen()
          }
        }}
      >
        {activeCount ? (
          // 场景名由下方 Banner 承担，这里只说明「筛选开着、生效几条」，不再重复标题
          <span className="fold-head__label">
            <Icon name="filter_list" size={18} />
            <span>筛选</span>
            <span className="fold-count">{activeCount} 项</span>
          </span>
        ) : (
          <span className="md-typescale-title-small" style={{ minWidth: 0 }}>
            场景
            {/* 没有生效筛选时始终说明「当前=不限」，展开/收起都读得懂 */}
            <span className="fold-any">任意</span>
          </span>
        )}
        <span className="row fold-head__actions">
          {/* 展开后清空由面板内的「清空」承担：同一面板两个清除按钮是冗余动作 */}
          {activeCount > 0 && !open && (
            <Button
              variant="text"
              className="fold-clear"
              aria-label="清除全部筛选"
              onClick={(e) => {
                e.stopPropagation()
                clearAll()
              }}
            >
              清除
            </Button>
          )}
          <span className="row md-typescale-label-large" style={{ color: 'var(--md-sys-color-primary)' }}>
            {open ? '收起' : '修改'}
            <Icon
              name="expand_more"
              size={18}
              style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 200ms' }}
            />
          </span>
        </span>
      </div>

      {open && (
        <div className="stack filter-panel">
          {techFilterTags.size > 0 && (
            <div className="row-wrap">
              <span className="md-typescale-label-medium text-faint">技巧筛选</span>
              {Array.from(techFilterTags).map((id) => {
                const tag = tagsById?.get(id)
                if (!tag) return null
                return (
                  <Chip
                    key={id}
                    tone="any"
                    size="sm"
                    selected
                    label={`${tag.label} ×`}
                    title={`移除「${tag.label}」`}
                    onClick={() => onTechFilterTagToggle?.(id)}
                  />
                )
              })}
            </div>
          )}

          <ScenarioTagPicker
            tags={tags}
            tagsById={tagsById}
            value={selected}
            onChange={applySelection}
            scenarioStats={scenarioStats}
            onQuickPick={() => setOpen(false)}
            loading={loading}
            resetSignal={resetSignal}
            onBulkSelect={() => setOpen(false)}
            ariaLabel="选择场景标签"
            emptyText="还没有标签。去「场景」页添加标签。"
          />
        </div>
      )}
    </Card>
  )
}
