/**
 * 技巧选择器弹层（竞技场「切换参战者」用）
 * ---------------------------------------------------------------------------
 * 交互参考 TTskills 记录页的选择器：
 *   · 关键字模糊搜索（名称 / 要点 / 解决什么问题 / 来源）
 *   · 场景限定按分组选（与对战页场景筛选同一个 ScenarioTagPicker），入口收起、点开是覆盖层：
 *     属于该场景的 + 在该场景打过对的，取并集 —— 打过但标签已不匹配的属于历史事实，
 *     不能从列表里消失
 *   · 最近搜索词（点了才算高信号词，存本机）
 *   · 排序档位可切换（本机记忆）：智能 / 积分 / 最新
 *
 * 版面（2026-12-08 改）：顶部固定搜索 + 工具行，技巧列表独占剩余高度并独立滚动，
 * 场景限定改成覆盖层。以前标签整块常驻，手机上把列表挤到只剩一两行。
 */

import { useEffect, useMemo, useState } from 'react'
import { Button, Dialog, TextField } from '../ui/index.jsx'
import { SortControl, SearchWithRecent, TechniqueListPanel } from '../ui/business.jsx'
import {
  SORT_OPTIONS,
  expectedLabelsOf,
  scenarioLabelsOf,
  techniqueInScenario,
} from '../lib/tech-domain.js'
import { useApp } from '../lib/store.jsx'
import { ScenarioTagPicker } from './ScenarioTagPicker.jsx'
import { techniqueMatcher } from '../lib/search.js'
import { dateShort } from '../lib/format.js'
import { START_RATING } from '../db/index.js'

const RECENT_KEY = 'ttarena.arena.recentSearches'
const SORT_KEY = 'ttarena.arena.pickerSort'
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
  const valid = ['smart', 'name', 'recent', 'rating', 'battles']
  try {
    const v = localStorage.getItem(SORT_KEY)
    return valid.includes(v) ? v : 'smart'
  } catch {
    return 'smart'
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
  /** 继承自当前场景的标签 */
  inheritTags = [],
  tags = [],
  tagsById,
  /** 对面卡已占用的技巧（不可再选） */
  excludeId,
  onPick,
  onClose,
}) {
  const app = useApp()
  const [search, setSearch] = useState('')
  const [activeTags, setActiveTags] = useState(inheritTags)
  const [recent, setRecent] = useState(loadRecent)
  const [sortBy, setSortBy] = useState(loadSort)
  // —— 新建技巧：默认收起，只在需要时展开，避免和「搜索」抢注意力 ——
  const [adding, setAdding] = useState(false)
  const [quickName, setQuickName] = useState('')
  const [saving, setSaving] = useState(false)
  // —— 场景限定：低频操作，默认收起，点入口才铺开（常驻会把技巧列表挤到只剩一两行） ——
  const [filterOpen, setFilterOpen] = useState(false)

  /**
   * 场景限定换了别的场景时，积分/场次必须按**限定场景自己**的榜来算。
   * 外部传进来的 boardRows 是外层场景（对战页当前场景）的榜；用户在这里把范围改成
   * 另一个场景后，仍按外层的分排序就是他反馈的「显示的积分还是外部的选择场景」。
   * 无差别时（没限定 / 限定恰好等于外层场景）不额外请求。
   */
  const inheritKey = useMemo(
    () => (inheritTags.length ? app.db.scenarioKeyOf(inheritTags) : ''),
    [app.db, inheritTags],
  )
  const scopeKey = useMemo(
    () => (activeTags.length ? app.db.scenarioKeyOf(activeTags) : ''),
    [app.db, activeTags],
  )
  const scopeDiffers = Boolean(scopeKey) && scopeKey !== inheritKey
  const scopeTagKey = activeTags.join(',')
  /** { key, rows }：rows 为 null = 该场景还没取到（加载中/失败） */
  const [scopeBoard, setScopeBoard] = useState({ key: '', rows: null })
  useEffect(() => {
    if (!scopeDiffers) return undefined
    let dead = false
    app.db
      .leaderboard({ tagIds: activeTags, includeSubScenarios: true })
      .then((rows) => {
        if (!dead) setScopeBoard({ key: scopeKey, rows: rows || [] })
      })
      .catch((err) => {
        if (dead) return
        // 取不到就按「该场景还没打过」处理，不让列表一直卡在「加载中」
        app.reportError(err, { action: 'pickerScopeBoard' })
        setScopeBoard({ key: scopeKey, rows: [] })
      })
    return () => {
      dead = true
    }
    // activeTags 是每次选择都新建的数组，用 join 后的串做依赖，避免同一组标签重复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeDiffers, scopeKey, scopeTagKey, app.db, app.version])

  const scopeReady = !scopeDiffers || (scopeBoard.key === scopeKey && scopeBoard.rows !== null)
  const effectiveRows = scopeDiffers && scopeReady ? scopeBoard.rows : boardRows
  // 按钮上显示限定场景名（单标签用标签名，多标签用项数），让「按哪个场景计分」一眼可见
  const scopeChipLabel = activeTags.length
    ? activeTags.length === 1
      ? tagsById?.get(activeTags[0])?.label || '1 项'
      : `${activeTags.length} 项`
    : ''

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
        expectedTags: activeTags,
      })
      if (row) {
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

  const boardMap = useMemo(
    () => new Map(effectiveRows.map((r) => [r.techniqueId, r])),
    [effectiveRows],
  )

  /** 技巧 → 打过的场景键集合（与排行榜数据行同源：ratings.scenarios，精确场景键） */
  const playedKeysByTech = useMemo(() => {
    const map = new Map()
    for (const [techId, list] of app.techScenarios) {
      map.set(techId, new Set(list.map((s) => s.key)))
    }
    return map
  }, [app.techScenarios])

  /**
   * 场景限定 = 属于该场景 ∪ 在该场景打过对（与排行榜数据行 + 补录的并集一致）。
   * 后者是历史事实：标签后来改过、数据是旧的，也不能从选择器里筛掉；没选限定词就不筛。
   */
  const inScene = (t) =>
    !activeTags.length ||
    techniqueInScenario(t, activeTags, app.parts, app.techniquesById, playedKeysByTech.get(t.id))

  const candidates = useMemo(() => {
    // 匹配口径与主页一致：全字段 + 预计适用标签 + 实打过场景标签
    const matches = techniqueMatcher(search, {
      fields: (t) => `${t.name} ${t.detail || ''} ${t.problem || ''} ${t.source || ''}`,
      expectedLabels: (t) => expectedLabelsOf(t, tagsById),
      scenarioLabels: (t) => scenarioLabelsOf(t.id, app.techScenarioTags, tagsById),
    })
    return techniques
      .filter((t) => t.is_active !== false && t.id !== excludeId)
      .filter((t) => matches(t) && inScene(t))
      .sort((a, b) => {
        const byName = () => a.name.localeCompare(b.name, 'zh-Hans-CN')
        if (sortBy === 'recent') {
          // 最近添加的排前
          return (b.created_at || '').localeCompare(a.created_at || '') || byName()
        }
        if (sortBy === 'name') return byName()
        if (sortBy === 'rating') {
          // 当前场景积分降序，没打过的按起步分
          const ra = boardMap.get(a.id)?.rating ?? START_RATING
          const rb = boardMap.get(b.id)?.rating ?? START_RATING
          return rb - ra || byName()
        }
        if (sortBy === 'battles') {
          // 该场景场次降序
          const ba = boardMap.get(a.id)?.battles ?? 0
          const bb = boardMap.get(b.id)?.battles ?? 0
          return bb - ba || byName()
        }
        // 智能排序：标签直接标在技巧上 > 该场景打过 > 其他；组内积分降序。
        // 这里只是排序偏好（组合成分并上来的标签排后者），不决定是否入列表。
        const cover = (t) => {
          const exp = t.expected_tags || []
          if (activeTags.length && activeTags.every((tag) => exp.includes(tag))) return 0
          if (boardMap.has(t.id)) return 1
          return 2
        }
        const ca = cover(a)
        const cb = cover(b)
        if (ca !== cb) return ca - cb
        const ra = boardMap.get(a.id)?.rating ?? START_RATING
        const rb = boardMap.get(b.id)?.rating ?? START_RATING
        if (ra !== rb) return rb - ra
        return byName()
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [techniques, search, activeTags, excludeId, boardMap, sortBy, tagsById, app.techScenarioTags, app.parts, app.techniquesById, playedKeysByTech])

  const rememberSearch = () => {
    const word = search.trim()
    if (!word) return
    const next = [word, ...recent.filter((w) => w !== word)].slice(0, 6)
    setRecent(next)
    saveRecent(next)
  }

  // 场景限定展开时，Esc 只关这一层（先回列表），不把整个换人弹窗一起关掉 ——
  // 否则用户在标签面板里按 Esc，连刚选好的场景限定都一起丢了。
  // 原生 <dialog> 的 Esc 会冒成 cancel 事件，所以这里在捕获阶段拦下并 preventDefault。
  useEffect(() => {
    if (!filterOpen) return undefined
    const onKey = (e) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setFilterOpen(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [filterOpen])

  return (
    <Dialog
      open
      fullscreen
      headline={title}
      onClose={onClose}
      actions={
        <Button variant="text" onClick={onClose}>
          取消
        </Button>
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
              options={SORT_OPTIONS.basic}
            />
            <div className="spacer" />
            <Button
              variant={activeTags.length ? 'tonal' : 'text'}
              icon="filter_list"
              title={
                activeTags.length
                  ? `点开调整场景限定；点掉标签即放宽范围。${
                      scopeDiffers ? '列表积分按这个限定场景计分。' : ''
                    }`
                  : '按标签限定候选技巧（不选 = 不限场景）'
              }
              onClick={() => setFilterOpen(true)}
            >
              {/* 只显示「N」会被读成「N 个场景」，也看不出现在按哪个场景计分 */}
              场景限定{scopeChipLabel ? ` · ${scopeChipLabel}` : ''}
            </Button>
          </div>
        </div>

        {/* aria-busy：限定场景的积分在路上时，让辅助技术知道这块内容正在更新（MD3 无障碍要求状态可感知） */}
        <div className="picker-list" aria-busy={scopeDiffers && !scopeReady ? true : undefined}>
          <TechniqueListPanel
            items={candidates}
            sortKey={sortBy}
            showSortValue={false}
            expectedTagsOf={(t) => expectedLabelsOf(t, app.tagsById)}
            onOpenDetail={(id) => app.openTechnique(id)}
            onToggle={(t) => {
              rememberSearch()
              onPick(t)
            }}
            metaOf={(t) => {
              // 限定场景的榜还没到：别拿外层场景的分冒充，直接说在加载
              if (scopeDiffers && !scopeReady) return '场景积分加载中…'
              const entry = boardMap.get(t.id)
              const bits = []
              if (sortBy === 'recent' && t.created_at) bits.push(`${dateShort(t.created_at)}添加`)
              bits.push(
                entry
                  ? `${entry.rating} 分 · ${entry.battles} 战 ${entry.wins} 胜 ${entry.losses} 负`
                  : `${START_RATING} 起步 · 该场景未出战`,
              )
              return bits.join(' · ')
            }}
            emptyText="没有匹配的技巧 —— 换个关键词，或点「场景限定」放宽范围。"
          />
        </div>

        <div className="picker-foot">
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

        {filterOpen && (
          <div className="picker-filter" role="group" aria-label="场景限定标签">
            <div className="picker-filter__head">
              <h3 className="md-typescale-title-small" style={{ margin: 0 }}>
                场景限定
              </h3>
              <div className="spacer" />
              {/* 已选条数与清空都由面板内的 ScenarioTagPicker 承担，这里不再重复 */}
              <Button variant="text" onClick={() => setFilterOpen(false)}>
                完成
              </Button>
            </div>
            <p className="picker-filter__hint md-typescale-body-small text-faint">
              不选 = 不限场景；选了就只看这些维度下的技巧，点掉标签即放宽。
            </p>
            <div className="picker-filter__body">
              <ScenarioTagPicker
                tags={tags}
                tagsById={tagsById}
                value={activeTags}
                onChange={setActiveTags}
                scenarioStats={app.scenarioStats}
                clearLabel="清空限定"
                ariaLabel="选择场景限定标签"
                emptyText="这个知识库还没有标签。"
                onEscape={() => setFilterOpen(false)}
              />
            </div>
          </div>
        )}
      </div>
    </Dialog>
  )
}
