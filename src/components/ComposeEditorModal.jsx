/**
 * 组合成分编辑弹窗（修改一条已有技巧的子技巧集合）。
 * 与 ComposeModal（向上新建组合、原技保留）语义不同：这里直接覆写该技巧的成分。
 * 入口：技巧详情弹窗的「编辑成分」按钮（组合技专用）。
 * 用 portal 挂 body：需要盖在详情弹窗之上，且避开外层 .modal 的 overflow/transform 定位陷阱。
 */
import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useApp, useAsync } from '../lib/store.jsx'
import { Button, Dialog } from '../ui/index.jsx'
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

export function ComposeEditorModal({ technique, selected, onSave, onClose }) {
  // onViewDetail 已内化为 app.openTechnique；onSave(ids) 保存成分集合
  const app = useApp()
  // 全局积分/场次统计：排序值显示与「智能」排序的数据源（与技巧页同口径）
  const stats = useAsync(() => app.db.techniques.stats(), [app.version])
  const statsMap = useMemo(
    () => new Map((stats.data || []).map((x) => [x.technique_id, x])),
    [stats.data],
  )
  const [ids, setIds] = useState(selected)
  const [sortKey, setSortKey] = useState('smart')
  const [search, setSearch] = useState('')
  const matches = techniqueMatcher(search, {
    fields: (t) => `${t.name} ${t.detail || ''}`,
    expectedLabels: (t) => expectedSearchWordsOf(t, app.tagsById),
    scenarioLabels: (t) => scenarioLabelsOf(t.id, app.techScenarioTags, app.tagsById),
  })
  const options = sortTechniques(
    app.techniques.filter((t) => {
      if (t.id === technique.id) return false
      return matches(t)
    }),
    sortKey,
    statsMap,
  )

  const toggle = (id) => setIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]))

  return createPortal(
    <Dialog
      open
      fullscreen
      headline={`编辑组合成分 · ${technique.name.slice(0, 14)}${technique.name.length > 14 ? '…' : ''}`}
      primaryAction={
        <Button variant="text" onClick={() => onSave(ids)}>
          保存成分
        </Button>
      }
      actions={
        <>
          <Button variant="text" onClick={onClose}>
            取消
          </Button>
          <Button variant="filled" onClick={() => onSave(ids)}>
            保存成分
          </Button>
        </>
      }
    >
      <p className="card-hint" style={{ marginTop: 0 }}>
        勾选子技巧，保存后列表里会显示数量。
      </p>
      <div style={{ marginBottom: 8 }}>
        <SearchWithRecent value={search} onChange={setSearch} placeholder="搜索子技巧…" />
        <SortControl value={sortKey} onChange={setSortKey} options={SORT_OPTIONS.basic} />
      </div>
      <TechniqueListPanel
        items={options}
        sortKey={sortKey}
        statsMap={statsMap}
        expectedTagsOf={(t) => expectedLabelsOf(t, app.tagsById)}
        dateOf={(t) => (t.created_at ? `${dateShort(t.created_at)}添加` : '')}
        onOpenDetail={(id) => app.openTechnique(id)}
        onToggle={(t) => toggle(t.id)}
        selectedIds={ids}
        emptyText="没有匹配的子技巧。"
      />
    </Dialog>,
    document.body,
  )
}
