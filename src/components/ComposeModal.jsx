/**
 * 快速组合弹窗（竞技场卡片「组合」按钮）
 * ---------------------------------------------------------------------------
 * 把当前卡片技巧与其他技巧组合成一条**新的组合技巧**（parent），
 * 成功后用它替换当前卡片。成分集合相同的组合视为重复，拒绝创建。
 * 移动端优先：大热区列表、少输入、按钮文案直说结果。
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useApp, useAsync } from '../lib/store.jsx'
import { Dialog, Button, FilterChip, TextField } from '../ui/index.jsx'
import { SortControl, SearchWithRecent, TechniqueListPanel } from '../ui/business.jsx'
import {
  SORT_OPTIONS,
  sortTechniques,
  expectedLabelsOf,
  expectedSearchWordsOf,
  scenarioLabelsOf,
} from '../lib/tech-domain.js'
import { techniqueMatcher } from '../lib/search.js'
import { dateShort } from '../lib/format.js'

export function ComposeModal({
  baseTech,
  onClose,
  onDone,
  submitLabel = '创建组合',
  description,
  /** 新技巧继承的适用标签：竞技场传当前场景标签，技巧页不传（空 = 不挂标签） */
  inheritTags = [],
}) {
  const app = useApp()
  // 全局积分/场次统计：排序值显示与「智能」排序的数据源（与技巧页同口径）
  const stats = useAsync(() => app.db.techniques.stats(), [app.version])
  const statsMap = useMemo(
    () => new Map((stats.data || []).map((x) => [x.technique_id, x])),
    [stats.data],
  )
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState([]) // 组合成员（不含 baseTech）
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [partsByParent, setPartsByParent] = useState(null) // { parent_id: [child_id] }
  // —— 快速新建技巧：成分库里没有合适的时，不退出弹窗也能记一条并直接组合进来 ——
  const [adding, setAdding] = useState(false)
  const [quickName, setQuickName] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let dead = false
    app.db.techniques
      .parts()
      .then((rows) => {
        if (dead) return
        const map = {}
        for (const r of rows) {
          ;(map[r.parent_id] ||= []).push(r.child_id)
        }
        setPartsByParent(map)
      })
      .catch(() => {
        if (!dead) setPartsByParent({})
      })
    return () => {
      dead = true
    }
  }, [app.db])

  const nameOf = useCallback(
    (id) => app.techniquesById?.get(id)?.name || '（未知技巧）',
    [app.techniquesById],
  )
  const short = useCallback((id) => nameOf(id).slice(0, 10), [nameOf])

  const autoName = useMemo(() => {
    const parts = [short(baseTech.id), ...selected.map(short)].join('+')
    return `${parts} 组合`
  }, [baseTech.id, selected, short])

  const [sortKey, setSortKey] = useState('smart')
  // 最近搜索（本机记忆）
  const [recentWords, setRecentWords] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('compose.recentWords') || '[]')
    } catch {
      return []
    }
  })
  const rememberWord = (w) => {
    const word = (w || '').trim()
    if (!word) return
    setRecentWords((list) => {
      const next = [word, ...list.filter((x) => x !== word)].slice(0, 6)
      try {
        localStorage.setItem('compose.recentWords', JSON.stringify(next))
      } catch {
        /* 存储不可用时仅会话内生效 */
      }
      return next
    })
  }
  const removeRecentWord = (w) => {
    setRecentWords((list) => {
      const next = list.filter((x) => x !== w)
      try {
        localStorage.setItem('compose.recentWords', JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }
  useEffect(() => {
    const word = search.trim()
    if (word.length >= 2) rememberWord(word)
  }, [search])
  const candidates = useMemo(() => {
    const kw = search.trim().toLowerCase()
    // 已选项保留在列表里（显示 ✓ 可再点取消），不再从这里排除
    // 匹配口径与主页一致：全字段 + 预计适用标签 + 实打过场景标签（techniqueMatcher 内部处理空词=全通过）
    const matches = techniqueMatcher(kw, {
      fields: (t) => `${t.name} ${t.detail || ''}`,
      expectedLabels: (t) => expectedSearchWordsOf(t, app.tagsById),
      scenarioLabels: (t) => scenarioLabelsOf(t.id, app.techScenarioTags, app.tagsById),
    })
    return Array.from(app.techniquesById?.values() || [])
      .filter((t) => t.is_active !== false && t.id !== baseTech.id)
      .filter(matches)
      .slice(0, 60)
  }, [app.techniquesById, app.tagsById, app.techScenarioTags, baseTech.id, search])
  const sortedCandidates = useMemo(
    () => sortTechniques(candidates, sortKey, statsMap),
    [candidates, sortKey, statsMap],
  )

  function toggle(id) {
    setSelected((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]))
  }

  /**
   * 快速新建成分技巧：只填名字，其余留空（后续去技巧页补详情）。
   * 新建即自动勾选 —— 这里的意图就是「把它组合进来」，不像换人选择器还要再点一次。
   */
  async function addQuick() {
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
        // provider 收 camelCase expectedTags（TechniqueForm 同款），snake_case 会被丢弃
        expectedTags: inheritTags,
      })
      if (row) {
        app.mergeTechnique(row)
        app.bump()
        setSelected((list) => (list.includes(row.id) ? list : [...list, row.id]))
        setQuickName('')
        setAdding(false)
        app.toast(`已记下「${row.name}」并加入组合`, 'success')
      }
    } catch (err) {
      app.reportError(err, { action: 'composeQuickAdd' })
      app.toast('没存上，稍后再试', 'error')
    } finally {
      setSaving(false)
    }
  }

  function mergeExpected() {
    const all = app.techniquesById
    const ids = [baseTech.id, ...selected]
    const tags = new Set()
    for (const id of ids) {
      for (const t of all?.get(id)?.expected_tags || []) tags.add(t)
    }
    return [...tags].sort()
  }

  async function submit() {
    if (!selected.length || busy) return
    const members = [...new Set([baseTech.id, ...selected])].sort()

    // 查重：任何已有组合的成分集合与本次相同 → 拒绝
    if (partsByParent) {
      for (const [pid, children] of Object.entries(partsByParent)) {
        const set = [...new Set(children)].sort()
        if (set.join(',') === members.join(',')) {
          app.toast(`已经存在该组合技巧：${nameOf(pid)}`, 'error')
          return
        }
      }
    }

    setBusy(true)
    try {
      const created = await app.db.techniques.create({
        name: (name.trim() || autoName).slice(0, 80),
        detail: null,
        problem: null,
        source: null,
        expectedTags: mergeExpected(),
      })
      if (created) app.mergeTechnique(created)
      await app.db.techniques.setParts(created.id, members)
      app.toast(`组合技巧「${created.name}」已创建`, 'success')
      await app.reload()
      onDone(created)
    } catch (err) {
      app.toast(`创建失败：${err?.message || '未知错误'}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open
      fullscreen
      headline="快速组合技巧"
      onClose={onClose}
      primaryAction={
        <Button variant="text" disabled={busy || !selected.length} onClick={submit}>
          {busy ? '创建中…' : submitLabel}
        </Button>
      }
      actions={
        <>
          <Button variant="text" onClick={onClose}>
            取消
          </Button>
          <Button variant="filled" disabled={busy || !selected.length} onClick={submit}>
            {busy ? '创建中…' : submitLabel}
          </Button>
        </>
      }
    >
      <div className="m3-form">
      <p className="card-hint">
        {description || '把当前技巧与其他技巧组合成一条新的组合技巧。成分相同的组合视为重复，无法再次创建。'}
      </p>

      <div className="td-item">
        <div className="td-label">当前技巧（组合成分之一）</div>
        <div style={{ fontWeight: 700, fontSize: 14.5 }}>
          <button type="button" className="tech-link" title="查看技巧详情" onClick={() => app.openTechnique(baseTech.id)}>
            {baseTech.name}
          </button>
        </div>
      </div>

      <TextField
        label="组合名称（自动预填，可改）"
        value={name}
        onValueChange={setName}
        placeholder={autoName}
      />

      {selected.length > 0 && (
        <div className="row-wrap">
          <span className="md-typescale-body-small text-faint">已选 {selected.length}</span>
          {selected.map((id) => (
            <FilterChip key={id} label={short(id)} selected onClick={() => toggle(id)} />
          ))}
        </div>
      )}

      <div className="stack-tight">
        <div className="md-typescale-body-small text-faint">
          选择要组合进来的技巧（可多选，再点一次取消）
        </div>
        <SearchWithRecent
          value={search}
          onChange={setSearch}
          recent={recentWords}
          onRemoveRecent={removeRecentWord}
          placeholder="搜索技巧名…"
        />
        {/* 新建入口放在列表**上方**：移动端弹窗内容会溢出底部，放列表下面就要先滚到底才看得见 */}
        <div className="row" style={{ gap: 8 }}>
          <SortControl value={sortKey} onChange={setSortKey} options={SORT_OPTIONS.basic} />
          <div className="spacer" />
          <Button variant="text" icon="add" onClick={() => setAdding(true)}>
            没有合适的？新建一条
          </Button>
        </div>

        {adding && (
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
              placeholder="记个名字秒存，直接加入组合"
            />
            <Button variant="filled" disabled={!quickName.trim() || saving} onClick={addQuick}>
              存一条
            </Button>
            <Button variant="text" onClick={() => setAdding(false)}>
              取消
            </Button>
          </div>
        )}

        <div className="compose-list">
          <TechniqueListPanel
            items={sortedCandidates}
            sortKey={sortKey}
            statsMap={statsMap}
            expectedTagsOf={(t) => expectedLabelsOf(t, app.tagsById)}
            dateOf={(t) => (t.created_at ? `${dateShort(t.created_at)}添加` : '')}
            onOpenDetail={(id) => app.openTechnique(id)}
            onToggle={(t) => toggle(t.id)}
            selectedIds={selected}
            emptyText="没有匹配的技巧。"
          />
        </div>
      </div>

      </div>
    </Dialog>
  )
}
