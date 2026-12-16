/**
 * 统一标签选择器（全站唯一入口）
 * ---------------------------------------------------------------------------
 * 站内所有「选标签」都走这一个组件：场景筛选、技巧预计适用、对战记录筛选、
 * 技巧库标签筛选、竞场换人时的场景限定。以前各处形态不一，有的能搜有的只能点。
 *
 * 能力：
 *   · 搜索：输入即筛，沿用 lib/tag-search.js（连写中文、别名、残片都能命中），命中词高亮
 *   · 选择：multiple 控制单选/多选；已选 chip 可单个移除，可一键清空
 *   · 键盘：↑↓ 移动高亮、回车选中/取消、Esc 清空搜索、空词退格删最后一项
 *   · 空态：没有标签 / 搜不到，都给一句明确的话
 *   · 移动端：chip 换行不溢出；窄屏候选列表限高可滚动（scrollable 可强制）
 *   · 受控：value / onChange 由外部持有，组件内部只放交互状态（搜索词、键盘高亮）
 *
 * 刻意不做下拉弹层：项目现有风格是平铺分组 chip，下拉会增加一层关闭动作，
 * 移动端还容易被误触关掉。需要滚动的是列表本身。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { matchTags } from '../lib/tag-search.js'
import { Button, TextField } from '../ui/index.jsx'
import { Chip } from '../ui/business.jsx'
import { UI_EXAMPLES } from '../lib/presets.js'

/** 按分组聚合并排序（组序 = 组内最小 sort_order，与场景管理页一致） */
function groupTags(tags) {
  const map = new Map()
  for (const tag of tags) {
    const key = tag.grp || '其他'
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(tag)
  }
  return [...map.entries()].sort(
    (a, b) =>
      Math.min(...a[1].map((t) => t.sort_order ?? 100)) -
      Math.min(...b[1].map((t) => t.sort_order ?? 100)),
  )
}

export function TagSelector({
  id,
  tags = [],
  value = [],
  onChange,
  /** true = 多选（默认）；false = 单选，再点已选中的一项即取消 */
  multiple = true,
  /** 平铺时按分组显示；搜索命中时按相关度平铺（组会打散命中顺序） */
  grouped = true,
  /** 每个分组多一个「任意」chip：点它清掉该组已选，表示该维度不参与筛选 */
  anyOption = false,
  loading = false,
  compact = false,
  /** 桌面端也把候选列表限高滚动（对话框内用，避免把弹窗撑太长） */
  scrollable = false,
  /** 已选 chip 区（单个移除 + 一键清空） */
  showSelected = true,
  allowClear = true,
  clearLabel = '清空',
  placeholder = '搜标签',
  searchHint = UI_EXAMPLES.tagSearchHint,
  emptyText = '还没有标签。去「场景」页添加标签。',
  searchable = true,
  /** 新建标签入口（技巧表单用），不传就不显示 */
  onCreate,
  createLabel = '新建标签',
  /** 全选命中后通知父级（场景筛选借它收起面板） */
  onBulkSelect,
  /** 搜索词变化通知父级（父级据此隐藏「常用场景」之类的静态块） */
  onSearchChange,
  /** Esc 时额外回调（弹层里用） */
  onEscape,
  ariaLabel = '选择标签',
  className,
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(-1)
  const chipRefs = useRef(new Map())

  const search = useMemo(() => matchTags(query, tags), [query, tags])
  const searching = Boolean(search.query)

  /** 候选：搜索时按相关度平铺；静止时按分组或平铺 */
  const visibleTags = searching ? search.matchedTags : tags
  const groups = useMemo(
    () => (grouped && !searching ? groupTags(visibleTags) : null),
    [grouped, searching, visibleTags],
  )

  /** 键盘顺序 = 屏幕上从上到下的顺序 */
  const keyboardTags = visibleTags
  const indexById = useMemo(() => {
    const map = new Map()
    keyboardTags.forEach((t, i) => map.set(t.id, i))
    return map
  }, [keyboardTags])

  const tagById = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags])

  // 搜索词变了：高亮位置归零，避免盲按回车选中一条意料之外的标签
  useEffect(() => {
    setActive(-1)
    onSearchChange?.(query)
    // onSearchChange 每次渲染都可能是新函数，这里只跟 query 走
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query])

  // 高亮项滚动进可视区（列表限高时尤其需要）
  useEffect(() => {
    if (active < 0) return
    const tag = keyboardTags[active]
    const el = tag && chipRefs.current.get(tag.id)
    el?.scrollIntoView?.({ block: 'nearest' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  const commit = (next) => onChange?.(next)

  const toggleId = (tagId) => {
    const has = value.includes(tagId)
    if (!multiple) {
      commit(has ? [] : [tagId])
      return
    }
    commit(has ? value.filter((x) => x !== tagId) : [...value, tagId])
  }

  const clearGroup = (list) => {
    const ids = new Set(list.map((t) => t.id))
    commit(value.filter((id) => !ids.has(id)))
  }

  const selectAllMatched = () => {
    if (!search.ids.length) return
    const merged = [...value]
    for (const id of search.ids) if (!merged.includes(id)) merged.push(id)
    commit(merged)
    setQuery('')
    setActive(-1)
    onBulkSelect?.()
  }

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!keyboardTags.length) return
      setActive((i) => (i < 0 ? 0 : (i + 1) % keyboardTags.length))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (!keyboardTags.length) return
      setActive((i) => (i <= 0 ? keyboardTags.length - 1 : i - 1))
      return
    }
    if (e.key === 'Enter') {
      const tag = active >= 0 ? keyboardTags[active] : null
      if (tag) {
        e.preventDefault()
        toggleId(tag.id)
      }
      return
    }
    if (e.key === 'Escape') {
      setQuery('')
      setActive(-1)
      onEscape?.()
      return
    }
    if (e.key === 'Backspace' && !query && multiple && value.length) {
      // 输入框是空的：退格删掉最后选中的一项，和系统标签输入框一致
      e.preventDefault()
      commit(value.slice(0, -1))
    }
  }

  // ---------------------------------------------------------------- 渲染片段

  const selectedTags = value.map((tagId) => tagById.get(tagId) || { id: tagId, label: tagId })

  const aliasNotes = useMemo(() => {
    if (!searching) return []
    const notes = []
    for (const tag of search.matchedTags) {
      const hits = (search.hits.get(tag.id) || []).filter((w) => w && w !== tag.label)
      if (hits.length) notes.push({ id: tag.id, text: `${hits.join('、')} → ${tag.label}` })
    }
    return notes
  }, [search, searching])

  const chipOf = (tag) => (
    <Chip
      key={tag.id}
      ref={(el) => {
        if (el) chipRefs.current.set(tag.id, el)
        else chipRefs.current.delete(tag.id)
      }}
      size={compact ? 'sm' : 'md'}
      label={tag.label}
      title={tag.aliases?.length ? `别名：${tag.aliases.join('、')}` : undefined}
      highlight={searching ? query : ''}
      active={active >= 0 && active === indexById.get(tag.id)}
      selected={value.includes(tag.id)}
      onClick={() => toggleId(tag.id)}
    />
  )

  const noTags = !tags.length
  const noMatch = searching && !visibleTags.length

  return (
    <div
      id={id}
      className={className ? `tag-selector ${className}` : 'tag-selector'}
      role="group"
      aria-label={ariaLabel}
    >
      {showSelected && selectedTags.length > 0 && (
        <div className="tag-selector__selected">
          <div className="tag-selector__selected-head">
            <span className="md-typescale-label-medium text-faint">
              已选 {selectedTags.length} 个
            </span>
            {allowClear && (
              <Button
                variant="text"
                className="tag-selector__clear"
                aria-label={clearLabel === '清空' ? '清空已选标签' : clearLabel}
                onClick={() => {
                  commit([])
                  setActive(-1)
                }}
              >
                {clearLabel}
              </Button>
            )}
          </div>
          <div className="tag-selector__chips">
            {selectedTags.map((tag) => (
              <Chip
                key={tag.id}
                size="sm"
                selected
                label={`${tag.label} ×`}
                title={`移除「${tag.label}」`}
                onClick={() => toggleId(tag.id)}
              />
            ))}
          </div>
        </div>
      )}

      {searchable && !noTags && (
        <div className="tag-selector__search">
          <TextField
            label={placeholder}
            value={query}
            placeholder={searchHint}
            onValueChange={setQuery}
            onKeyDown={onKeyDown}
          />
        </div>
      )}

      {searching && (
        <div className="tag-selector__meta">
          {visibleTags.length > 0 ? (
            <>
              <span className="md-typescale-body-small text-faint">
                命中 {visibleTags.length} 个标签
              </span>
              {multiple && (
                <Button variant="tonal" className="tag-selector__bulk" onClick={selectAllMatched}>
                  全选命中
                </Button>
              )}
            </>
          ) : (
            <span className="md-typescale-body-small text-faint">
              没有匹配「{query.trim()}」的标签
            </span>
          )}
        </div>
      )}

      {aliasNotes.length > 0 && (
        <p className="tag-selector__note md-typescale-body-small text-faint">
          别名命中：
          {aliasNotes.map((n, i) => (
            <span key={n.id}>
              {i > 0 && ' · '}
              {n.text}
            </span>
          ))}
        </p>
      )}

      <div
        className={`tag-selector__list${scrollable ? ' tag-selector__list--scroll' : ''}`}
      >
        {noTags ? (
          <p className="md-typescale-body-medium text-faint">
            {loading ? '标签加载中…' : emptyText}
          </p>
        ) : noMatch ? (
          <p className="tag-selector__note md-typescale-body-small text-faint">
            {UI_EXAMPLES.tagAliasHint}
          </p>
        ) : groups ? (
          <div className="tag-selector__groups">
            {groups.map(([grp, list]) => {
              const anyOn = !list.some((tag) => value.includes(tag.id))
              return (
                <div className="tag-selector__group" key={grp}>
                  <div className="tag-selector__group-label md-typescale-label-medium text-faint">
                    {grp}
                  </div>
                  <div className="tag-selector__chips">
                    {anyOption && (
                      <Chip
                        tone="any"
                        size={compact ? 'sm' : 'md'}
                        label="任意"
                        selected={anyOn}
                        title={
                          anyOn
                            ? `「${grp}」不限：该维度不参与筛选`
                            : `点一下把「${grp}」改回不限`
                        }
                        onClick={() => clearGroup(list)}
                      />
                    )}
                    {list.map((tag) => chipOf(tag))}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="tag-selector__chips">{visibleTags.map((tag) => chipOf(tag))}</div>
        )}
      </div>

      {!noTags && onCreate && (
        <div className="tag-selector__actions">
          <Button variant="text" icon="add" onClick={onCreate}>
            {createLabel}
          </Button>
        </div>
      )}
    </div>
  )
}