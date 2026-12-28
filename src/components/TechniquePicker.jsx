/**
 * 技巧选择器弹层（竞技场「切换参战者」用）
 * ---------------------------------------------------------------------------
 * 2026-12-16 改：把原来的独立「挑相近场景」入口并进这里，候选改成动态分组：
 *   · 组 1：当前场景 —— 属于该场景的技巧（点上就直接上场）
 *   · 组 2..n：与该场景标签有重合的历史场景，每个相近场景一组
 * 组间按相近度排（重合标签数 → 组内最高分 → 场次），组内按用户选择的档位排。
 * 原来那套「场景限定」覆盖层和「智能排序」都撤了：分组本身就承担了筛选职责，
 * 而「智能」对用户是黑箱，只保留「积分 / 最近」两个有明确含义的档位。
 *
 * 版面：顶部固定搜索 + 工具行，分组列表独占剩余高度并独立滚动。
 *
 * 2026-12-18 通用化：它现在是全站唯一的「按场景找技巧」选择器。
 *   · 单选（默认）：竞技场「切换参战者」，点一条即回调 onPick；
 *   · 多选（multi）：编辑技巧的组合成分，勾选多条后一次性 onConfirm。
 * 原来那套「快速组合弹窗」已删除，组合能力收进技巧编辑。
 */

import { useEffect, useMemo, useState } from 'react'
import { Button, Dialog, Icon, TextField } from '../ui/index.jsx'
import { SortControl, SearchWithRecent, TechniqueListPanel } from '../ui/business.jsx'
import { expectedLabelsOf, expectedSearchWordsOf, labelsOf } from '../lib/tech-domain.js'
import { buildScenarioGroups } from '../lib/scenario-groups.js'
import { useApp } from '../lib/store.jsx'
import { track } from '../lib/analytics.js'
import { techniqueMatcher } from '../lib/search.js'
import { dateShort } from '../lib/format.js'
import { START_RATING } from '../db/index.js'

const RECENT_KEY = 'ttarena.arena.recentSearches'
const SORT_KEY = 'ttarena.arena.pickerSort'

/** 组内排序：只有两个有明确含义的档位（老键名「智能/名称/场次」一律回落积分） */
const PICKER_SORTS = [
  { id: 'rating', label: '积分' },
  { id: 'recent', label: '最近' },
]

function loadRecent() {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]')
    return Array.isArray(raw) ? raw.slice(0, 6) : []
  } catch {
    return []
  }
}

function saveRecent(words) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(words.slice(0, 6)))
  } catch {
    /* 隐私模式下存不了就算了 */
  }
}

function loadSort() {
  try {
    const v = localStorage.getItem(SORT_KEY)
    return v === 'recent' ? 'recent' : 'rating'
  } catch {
    return 'rating'
  }
}

function saveSort(v) {
  try {
    localStorage.setItem(SORT_KEY, v)
  } catch {
    /* 存不了就算了 */
  }
}

export function TechniquePicker({
  title,
  techniques,
  /** 当前场景的榜单行（有 = 该场景打过） */
  boardRows = [],
  /** 当前场景标签（组 1 的范围，也是相近度计算的基准） */
  inheritTags = [],
  tagsById,
  /** 对面卡已占用的技巧（不可再选） */
  excludeId,
  /** 单选模式：点一条就回调（竞技场换人） */
  onPick,
  onClose,
  /**
   * 多选模式（编辑组合成分）：勾选多条后一次性确认。
   * 同一套「按场景找技巧」的分组 + 搜索，不再另造一套重复实现。
   */
  multi = false,
  selectedIds,
  confirmLabel = '保存成分',
  onConfirm,
}) {
  const app = useApp()
  const selectedKey = (selectedIds || []).join(',')
  const [picked, setPicked] = useState(() => (selectedIds || []).slice())
  useEffect(() => {
    setPicked(selectedKey ? selectedKey.split(',') : [])
  }, [selectedKey])
  const togglePicked = (t) => {
    setPicked((list) => (list.includes(t.id) ? list.filter((x) => x !== t.id) : [...list, t.id]))
  }
  const [search, setSearch] = useState('')
  const [recent, setRecent] = useState(loadRecent)
  const [sortBy, setSortBy] = useState(loadSort)
  /**
   * 2026-12-28：按场景分的组可折叠。存「收起了哪些组」的 key 集合，
   * 默认全展开（不改变原有浏览习惯）；只有组件生命周期内有效，关掉弹层即重置。
   * 组 key 用 group.key || 'current'（与渲染时的 section key 同源）。
   */
  const [collapsed, setCollapsed] = useState(() => new Set())
  const toggleGroup = (key) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  // —— 新建技巧：默认收起，只在需要时展开，避免和「搜索」抢注意力 ——
  const [adding, setAdding] = useState(false)
  const [quickName, setQuickName] = useState('')
  const [saving, setSaving] = useState(false)
  /**
   * 相近场景的积分要跨场景取（当前场景只有一份榜），一次拉全量积分行即可：
   * 数据量很小，逐场景请求反而更慢，也容易在滚动时抖。
   */
  const [ratingRows, setRatingRows] = useState(null)

  useEffect(() => {
    let dead = false
    app.db
      .leaderboardAll()
      .then((rows) => {
        if (!dead) setRatingRows(rows || [])
      })
      .catch((err) => {
        if (dead) return
        // 取不到就按「只有当前场景」处理，不让列表一直卡在加载中
        app.reportError(err, { action: 'pickerAllRatings' })
        setRatingRows([])
      })
    return () => {
      dead = true
    }
    // 打完一场立刻重开弹层要看到新分，所以跟着 app.version 重新拉
  }, [app.db, app.version, app.reportError])

  const inheritKey = useMemo(
    () => (inheritTags.length ? app.db.scenarioKeyOf(inheritTags) : ''),
    [app.db, inheritTags],
  )

  /**
   * 有搜索词时，候选必须是「全库」，不能只是分组里露出来的那些：
   * 零重合场景（tag 完全不重合）与没打标签的技巧平时不进分组，
   * 如果还在分组结果上过滤，这些技巧就永远搜不到。
   */
  const searchActive = Boolean(search.trim())

  const groups = useMemo(() => {
    // 全量积分行没到之前，先用外层场景的榜兜底，避免第一帧整列都是「1500 起步」
    const rows = ratingRows || boardRows || []
    return buildScenarioGroups({
      currentTagIds: inheritTags,
      techniques,
      parts: app.parts,
      techniquesById: app.techniquesById,
      scenarioStats: app.scenarioStats,
      ratingRows: rows,
      excludeId,
      sortBy,
      // 无搜索：保持原样（8 个相近场景组 / 每组 80 条）
      // 有搜索：不截断，并补一个「其他技巧」组，让命中判定能覆盖全库
      limitGroups: searchActive ? null : 8,
      limitPerGroup: searchActive ? null : 80,
      includeUnassigned: searchActive,
    })
    // inheritTags 每次渲染都是新数组，用场景键做依赖；boardRows 同理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    inheritKey,
    techniques,
    app.parts,
    app.techniquesById,
    app.scenarioStats,
    ratingRows,
    boardRows,
    excludeId,
    sortBy,
    searchActive,
  ])

  /** 关键字匹配口径与主页一致：全字段（含备注）+ 预计适用标签 + 实打过场景标签 */
  const matchedGroups = useMemo(() => {
    const matches = techniqueMatcher(search, {
      fields: (t) =>
        `${t.name} ${t.detail || ''} ${t.problem || ''} ${t.note || ''} ${t.source || ''}`,
      expectedLabels: (t) => expectedSearchWordsOf(t, tagsById),
      scenarioLabels: (t) => {
        const list = app.techScenarioTags?.get(t.id)
        if (!list?.size) return []
        const words = []
        for (const id of list) {
          const tag = tagsById?.get(id)
          if (tag) words.push(tag.label, ...(tag.aliases || []))
        }
        return words
      },
    })
    if (!searchActive) return groups
    return groups
      .map((g) => ({ ...g, items: g.items.filter((it) => matches(it.technique)) }))
      .filter((g) => g.items.length > 0)
  }, [groups, search, searchActive, tagsById, app.techScenarioTags])

  // 搜索时把折叠全部展开：命中的条目不能被折叠状态藏住。搜索期间再手动折叠仍生效。
  useEffect(() => {
    if (searchActive) setCollapsed(new Set())
  }, [searchActive])

  const totalShown = matchedGroups.reduce((n, g) => n + g.items.length, 0)

  const addQuick = async () => {
    const name = quickName.trim()
    if (!name || saving) return
    setSaving(true)
    try {
      const row = await app.db.techniques.create({
        name,
        detail: null,
        problem: null,
        source: '自己悟的',
        note: null,
        // 注意：provider 收 camelCase expectedTags（TechniqueForm 同款），传 snake_case 会被丢弃
        expectedTags: inheritTags,
      })
      if (row) {
        track('technique_create', { source: 'quick', domainId: app.domainId })
        app.mergeTechnique(row)
        app.toast(`已记下「${row.name}」，点列表即可上场`, 'success')
        setQuickName('')
        setAdding(false)
      }
    } catch (err) {
      app.reportError(err, { action: 'pickerQuickAdd' })
      app.toast('没存上，稍后再试', 'error')
    } finally {
      setSaving(false)
    }
  }

  const rememberSearch = () => {
    const word = search.trim()
    if (!word) return
    const next = [word, ...recent.filter((w) => w !== word)].slice(0, 6)
    setRecent(next)
    saveRecent(next)
  }

  return (
    <Dialog
      open
      fullscreen
      headline={title}
      onClose={onClose}
      primaryAction={
        multi ? (
          <Button variant="text" onClick={() => onConfirm?.(picked)}>
            {confirmLabel}
          </Button>
        ) : undefined
      }
      actions={
        <>
          <Button variant="text" onClick={onClose}>
            取消
          </Button>
          {multi && (
            <Button variant="filled" onClick={() => onConfirm?.(picked)}>
              {confirmLabel}
            </Button>
          )}
        </>
      }
    >
      <div className="picker-layout">
        <div className="picker-head">
          <SearchWithRecent
            value={search}
            onChange={setSearch}
            onSubmit={rememberSearch}
            recent={recent}
            placeholder="搜关键字：名称 / 要点 / 解决什么问题…"
          />

          <div className="picker-toolbar">
            <SortControl
              value={sortBy}
              onChange={(v) => {
                setSortBy(v)
                saveSort(v)
              }}
              options={PICKER_SORTS}
            />
            <div className="spacer" />
          </div>
        </div>

        <div className="picker-list">
          {ratingRows === null && (
            <p className="md-typescale-body-small text-faint">积分加载中…</p>
          )}

          {matchedGroups.map((group) => {
            const labels = labelsOf(group.tagIds, tagsById)
            const groupKey = group.key || 'current'
            const isCollapsed = collapsed.has(groupKey)
            const listId = `picker-group-list-${groupKey}`
            return (
              <section className="picker-group" key={groupKey}>
                <button
                  type="button"
                  className={`picker-group__head${group.isCurrent ? ' is-current' : ''}${
                    isCollapsed ? ' is-collapsed' : ''
                  }`}
                  aria-expanded={!isCollapsed}
                  aria-controls={listId}
                  onClick={() => toggleGroup(groupKey)}
                >
                  <span className="picker-group__kind">
                    {group.isCurrent ? '当前场景' : group.isOthers ? '其他技巧' : '相近场景'}
                  </span>
                  {group.isOthers ? (
                    <span className="picker-group__name">不属于上面任何场景</span>
                  ) : (
                    <span className="picker-group__name" title={labels}>
                      {labels}
                    </span>
                  )}
                  {!group.isCurrent && !group.isOthers && (
                    <span className="picker-group__meta tabular">
                      重合 {group.overlapCount}/{group.tagIds.length}
                      {group.topRating ? ` · 最高 ${group.topRating} 分` : ''}
                    </span>
                  )}
                  <span className="picker-group__meta tabular">
                    {searchActive ? group.items.length : group.total} 条
                  </span>
                  <Icon
                    name="expand_more"
                    size={20}
                    className="picker-group__chev"
                    style={{ transform: isCollapsed ? 'rotate(-90deg)' : 'none' }}
                  />
                </button>

                {!isCollapsed && (
                  <div id={listId}>
                    <TechniqueListPanel
                      items={group.items.map((it) => it.technique)}
                      sortKey={sortBy}
                      showSortValue={false}
                      expectedTagsOf={(t) => expectedLabelsOf(t, app.tagsById)}
                      onOpenDetail={(id) => app.openTechnique(id)}
                      onToggle={(t) => {
                        rememberSearch()
                        if (multi) togglePicked(t)
                        else onPick?.(t)
                      }}
                      selectedIds={multi ? picked : undefined}
                      metaOf={(t) => {
                        const it = group.items.find((x) => x.technique.id === t.id)
                        const bits = []
                        if (sortBy === 'recent' && t.created_at) bits.push(`${dateShort(t.created_at)} 添加`)
                        if (it?.hasRow) {
                          bits.push(`${it.rating} 分 · ${it.battles} 战 ${it.wins} 胜 ${it.losses} 负`)
                        } else {
                          bits.push(`${START_RATING} 起步 · 该场景未出战`)
                        }
                        return bits.join(' · ')
                      }}
                      emptyText="本场景还没有技巧 —— 往下看相近场景。"
                    />
                  </div>
                )}
              </section>
            )
          })}

          {matchedGroups.length === 0 && (
            <p className="md-typescale-body-medium text-faint">
              没有匹配的技巧 —— 换个关键词，或清空搜索看全部。
            </p>
          )}
          {matchedGroups.length > 0 && totalShown === 0 && (
            <p className="md-typescale-body-medium text-faint">没有匹配的技巧。</p>
          )}
        </div>

        <div className="picker-foot">
          {multi && (
            <p className="md-typescale-body-small text-faint" style={{ margin: '0 0 8px' }}>
              已选 {picked.length} 条 · 选完点「{confirmLabel}」
            </p>
          )}
          {adding ? (
            <div className="quick-add">
              <TextField
                label="新技巧名称"
                value={quickName}
                autoFocus
                onValueChange={setQuickName}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addQuick()
                  }
                }}
                disabled={saving}
                placeholder="打球悟了新招？记个名字秒存"
              />
              <Button variant="filled" disabled={!quickName.trim() || saving} onClick={addQuick}>
                存一条
              </Button>
              <Button variant="text" onClick={() => setAdding(false)}>
                取消
              </Button>
            </div>
          ) : (
            <div className="row" style={{ justifyContent: 'center' }}>
              <Button variant="text" icon="add" onClick={() => setAdding(true)}>
                没有合适的？新建一条
              </Button>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  )
}
