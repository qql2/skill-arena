import { useEffect, useMemo, useRef, useState } from 'react'
import { useApp, useAsync } from '../lib/store.jsx'
import { Button, Card, Checkbox, Dialog, Empty, Loading, MenuButton, TextField, useConfirm } from '../ui/index.jsx'
import { SortControl, TechniqueListPanel } from '../ui/business.jsx'
import {
  SORT_OPTIONS,
  sortTechniques,
  expandToLeaves,
  expectedLabelsOf,
  expectedSearchWordsOf,
  scenarioLabelsOf,
  techniqueBelongsToScenario,
} from '../lib/tech-domain.js'
import { TechniqueForm } from '../components/TechniqueForm.jsx'
import { TagSelector } from '../components/TagSelector.jsx'
import { dateShort, percent } from '../lib/format.js'
import { track } from '../lib/analytics.js'
import { techniqueMatcher } from '../lib/search.js'
import { promoteTechniqueImage } from '../lib/technique-images.js'

/**
 * 技巧表单对话框：窄屏走 full-screen（主操作在顶栏），宽屏仍是卡片对话框。
 * 提交按钮两种形态共用同一份表单状态与校验。
 */
function TechniqueFormDialog({ open, headline, initial, submitLabel, onSubmit, onClose }) {
  const formRef = useRef(null)
  const [canSubmit, setCanSubmit] = useState(false)
  const submit = () => formRef.current?.submit()

  return (
    <Dialog
      open={open}
      fullscreen
      headline={headline}
      onClose={onClose}
      primaryAction={
        <Button variant="text" disabled={!canSubmit} onClick={submit}>
          {submitLabel}
        </Button>
      }
      actions={
        <>
          <Button variant="text" onClick={onClose}>
            取消
          </Button>
          <Button variant="filled" disabled={!canSubmit} onClick={submit}>
            {submitLabel}
          </Button>
        </>
      }
    >
      <TechniqueForm
        ref={formRef}
        initial={initial}
        submitLabel={submitLabel}
        hideActions
        onCanSubmitChange={setCanSubmit}
        onCancel={onClose}
        onSubmit={onSubmit}
      />
    </Dialog>
  )
}

export default function TechniquesView({ route, navigate }) {
  const app = useApp()
  const [search, setSearch] = useState('')
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState(null) // 正在编辑的技巧
  const [showArchived, setShowArchived] = useState(false)
  const [busy, setBusy] = useState(false)
  const [techFilterTags, setTechFilterTags] = useState(new Set()) // 技巧独立筛选标签
  const [tagFilterOpen, setTagFilterOpen] = useState(false)
  const [confirm, confirmDialog] = useConfirm()

  // 从排行榜空场景的「新建技巧」跳来时，直接展开新建流程，并带上当前场景标签。
  const createRequested = route?.params?.get('create') === '1'
  const createTags = useMemo(
    () => (route?.params?.get('tags') || '').split(',').map((s) => s.trim()).filter(Boolean),
    [route],
  )
  useEffect(() => {
    if (createRequested) setCreating(true)
  }, [createRequested])

  const stats = useAsync(() => app.db.techniques.stats(), [app.version])
  const statsMap = useMemo(
    () => new Map((stats.data || []).map((s) => [s.technique_id, s])),
    [stats.data],
  )

  const usedAsChild = useMemo(() => {
    const map = new Map()
    for (const p of app.parts) {
      if (!map.has(p.child_id)) map.set(p.child_id, [])
      map.get(p.child_id).push(p.parent_id)
    }
    return map
  }, [app.parts])

  const list = useMemo(() => {
    const filterTags = [...techFilterTags]
    return app.techniques.filter((t) => {
      if (!showArchived && !t.is_active) return false
      
      // 技巧独立筛选标签 = 场景归属：与排行榜/选择器同一判据（空选不限）。
      // 另加：在「覆盖所选标签」的场景里实战过的技巧也算命中 —— 否则会出现
      // 「榜单上排第一的技巧，在技巧库按同一个场景筛选时被丢掉」的自相矛盾。
      if (filterTags.length > 0) {
        const belongs = techniqueBelongsToScenario(t, filterTags, app.parts, app.techniquesById)
        if (!belongs) {
          const foughtInCovering = (app.techScenarios?.get(t.id) || []).some((row) => {
            const ids = String(row.key || '').split('+').filter(Boolean)
            return filterTags.every((id) => ids.includes(id))
          })
          if (!foughtInCovering) return false
        }
      }
      
      // 模糊匹配：拆词 AND + 子序列；另加两个场景来源（预计适用标签 / 实战打过有积分的场景标签）
      const matches = techniqueMatcher(search, {
        fields: (t) => `${t.name} ${t.detail || ''} ${t.problem || ''} ${t.source || ''}`,
        expectedLabels: (t) => expectedSearchWordsOf(t, app.tagsById),
        scenarioLabels: (t) => scenarioLabelsOf(t.id, app.techScenarioTags, app.tagsById),
      })
      if (!matches(t)) return false
      return true
    })
  }, [app.techniques, app.tagsById, app.techScenarioTags, app.techScenarios, app.parts, app.techniquesById, search, showArchived, techFilterTags])

  /** 排序（通用 sortTechniques）：default=库里原序（活跃优先、创建倒序） */
  const [sortKey, setSortKey] = useState('default')
  const sortedList = useMemo(
    () => sortTechniques(list, sortKey, statsMap),
    [list, sortKey, statsMap],
  )

  /** 分批渲染：一次只往 DOM 放 PAGE_SIZE 行，滚到底自动加载下一批（229 条全量渲染手机上太卡） */
  const PAGE_SIZE = 30
  const [visible, setVisible] = useState(PAGE_SIZE)
  useEffect(() => {
    setVisible(PAGE_SIZE)
  }, [search, showArchived])

  const shown = sortedList.slice(0, visible)
  const sentinelRef = useRef(null)
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || visible >= sortedList.length) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          // 触发即断开：不切的话 React 重渲染前 IO 会连发，一帧内把所有分页全加载完（分页失效）
          io.disconnect()
          setVisible((v) => v + PAGE_SIZE)
        }
      },
      { rootMargin: '200px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [visible, sortedList.length])

  async function run(fn, okMessage) {
    setBusy(true)
    try {
      const result = await fn()
      if (okMessage) app.toast(okMessage, 'success')
      app.bump()
      return result
    } catch (err) {
      app.reportError(err, { action: 'createTechnique' })
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete(t) {    const stat = statsMap.get(t.id)
    const used = (stat?.battles || 0) > 0
    if (used) {
      const archive = await confirm({
        title: `「${t.name}」已经打过 ${stat.battles} 场`,
        message: '删除会把对战记录一起弄丢，积分也会消失。改成归档吗？（历史对战保留，只是不再出现在竞技场里）',
        confirmLabel: '改成归档',
        cancelLabel: '不删了',
      })
      if (archive) await run(() => app.db.techniques.archive(t.id), '已归档')
      return
    }
    const ok = await confirm({
      title: `删除技巧「${t.name}」？`,
      message: '删除后不可恢复。',
      confirmLabel: '删除',
      danger: true,
    })
    if (ok) await run(() => app.db.techniques.remove(t.id), '已删除')
  }

  /** MD3 列表行：主操作外收进溢出菜单，避免每行 5 个按钮 */
  const rowActionsOf = (t) => [
    { id: 'history', label: '查看记录' },
    { id: 'edit', label: '编辑' },
    t.is_active ? { id: 'archive', label: '归档' } : { id: 'restore', label: '恢复' },
    { id: 'delete', label: '删除', danger: true },
  ]

  const runRowAction = (id, t) => {
    if (id === 'history') navigate('history', { technique: t.id })
    else if (id === 'edit') setEditing(t)
    else if (id === 'archive') run(() => app.db.techniques.archive(t.id), '已归档')
    else if (id === 'restore') run(() => app.db.techniques.restore(t.id), '已恢复')
    else if (id === 'delete') handleDelete(t)
  }

  return (
    <>
      <Card variant="outlined">
        <div className="m3-card__head">
          <div>
            <h2 className="md-typescale-title-medium" style={{ margin: 0 }}>技巧库（{app.techniques.length} 条）</h2>
          </div>
          <div className="btn-row">
            <TextField value={search} onValueChange={setSearch} label="搜名称或要点" />
            <SortControl value={sortKey} onChange={setSortKey} options={SORT_OPTIONS.full} />
            <Button variant="filled" icon="add" onClick={() => setCreating(true)}>
              新建技巧
            </Button>
          </div>
        </div>
        
        {/* 技巧独立筛选区：与全站同一个 TagSelector（可搜、可清空）。默认收起，别把列表顶下去 */}
        <div className="btn-row" style={{ marginTop: 4, marginBottom: 6 }}>
          <Button
            variant="text"
            icon="filter_list"
            aria-expanded={tagFilterOpen}
            onClick={() => setTagFilterOpen((v) => !v)}
          >
            按标签筛选{techFilterTags.size ? ` · ${techFilterTags.size}` : ''}
          </Button>
        </div>
        {tagFilterOpen && (
          <div style={{ marginBottom: 12 }}>
            <TagSelector
              tags={app.tags}
              value={[...techFilterTags]}
              onChange={(ids) => setTechFilterTags(new Set(ids))}
              multiple
              anyOption
              compact
              clearLabel="清空标签"
              ariaLabel="按标签筛选技巧"
            />
          </div>
        )}

        <div className="btn-row" style={{ marginBottom: 10 }}>
          <Checkbox
            checked={showArchived}
            onCheckedChange={setShowArchived}
            label="显示已归档"
          />
        </div>

        {stats.loading && !stats.data && <Loading />}
        {!stats.loading && !list.length && (
          <Empty title={app.techniques.length ? '没有匹配的技巧' : '还没有技巧'}>
            {app.techniques.length ? '换个关键词试试。' : '点「新建技巧」，满两条就能开对决。'}
          </Empty>
        )}

        {list.length > 0 && (
          <>
            <TechniqueListPanel
              items={shown}
              sortKey={sortKey}
              statsMap={statsMap}
              unconstrained
              dateOf={(t) => (t.created_at ? dateShort(t.created_at) : '')}
              onOpenDetail={(id) => app.openTechnique(id)}
              onToggle={(t) => app.openTechnique(t.id)}
              rowClassOf={(t) => (!t.is_active ? 'muted' : '')}
              badgesOf={(t) =>
                !t.is_active ? (
                  <span className="m3-badge m3-badge--neutral" style={{ marginLeft: 6 }}>
                    已归档
                  </span>
                ) : null
              }
              metaOf={(t) => {
                const s = statsMap.get(t.id)
                const children = expandToLeaves(t.id, app.parts, app.techniquesById)
                const parents = usedAsChild.get(t.id) || []
                return [
                  // 积分只在排序值没显示它时才放 meta，避免重复
                  sortKey === 'rating' || sortKey === 'smart' ? '' : `${s?.overall_rating ?? 1500}分`,
                  s?.battles ? `${s.battles}场` : '未出战',
                  s?.battles ? percent(s.wins / s.battles) : '',
                  s?.scenario_count ? `${s.scenario_count}场景` : '',
                  children.length ? `组合${children.length}` : '',
                  parents.length ? `被引${parents.length}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              }}
              expectedTagsOf={(t) => expectedLabelsOf(t, app.tagsById)}
              subOf={(t) => (
                <div onClick={(e) => e.stopPropagation()}>
                  {t.detail && (
                    <div className="card-hint" style={{ marginTop: 0 }}>
                      {t.detail.length > 60 ? `${t.detail.slice(0, 60)}…` : t.detail}
                    </div>
                  )}
                  {t.source && (
                    <div className="card-hint hide-sm" style={{ marginTop: 2 }}>
                      来源：
                      {/^https?:\/\//i.test(t.source) ? (
                        <a href={t.source} target="_blank" rel="noreferrer">
                          {t.source.length > 40 ? `${t.source.slice(0, 40)}…` : t.source}
                        </a>
                      ) : t.source.length > 40 ? (
                        `${t.source.slice(0, 40)}…`
                      ) : (
                        t.source
                      )}
                    </div>
                  )}
                </div>
              )}
              actionsOf={(t) => (
                <MenuButton
                  iconOnly
                  icon="more_vert"
                  ariaLabel={`「${t.name}」的操作`}
                  disabled={busy}
                  items={rowActionsOf(t)}
                  onSelect={(id) => runRowAction(id, t)}
                />
              )}
            />
            {visible < list.length ? (
              <div ref={sentinelRef} className="card-hint" style={{ textAlign: 'center', padding: '8px 0' }}>
                已显示 {shown.length} / {list.length} 条，继续滚动加载…
              </div>
            ) : (
              list.length > PAGE_SIZE && (
                <div className="card-hint" style={{ textAlign: 'center', padding: '8px 0' }}>
                  已显示全部 {list.length} 条
                </div>
              )
            )}
          </>
        )}
      </Card>

      {creating && (
        <TechniqueFormDialog
          open
          headline="新建技巧"
          submitLabel="创建"
          initial={createTags.length ? { expected_tags: createTags } : undefined}
          onClose={() => setCreating(false)}
          onSubmit={async (data) => {
            // imageDraftKey / imageUpload 都不是数据库字段：前者是本机暂存键，
            // 后者是「新建时还没有 id、传不上去」的图，创建成功后补传。
            const { imageDraftKey, imageUpload, ...payload } = data
            const row = await run(() => app.db.techniques.create(payload), '技巧已创建')
            if (!row) return // 失败：弹窗保留，用户填的表单不丢
            track('technique_create', { source: 'form', domainId: app.domainId })
            app.mergeTechnique(row)
            if (imageUpload) {
              try {
                const url = await app.db.images.uploadTechniqueImage(
                  row.id,
                  imageUpload.blob,
                  imageUpload.contentType,
                )
                const updated = await app.db.techniques.update(row.id, { imageUrl: url })
                app.mergeTechnique(updated || { ...row, image_url: url })
              } catch (err) {
                app.reportError(err, { action: 'uploadImage' })
              }
            }
            if (imageDraftKey) promoteTechniqueImage(imageDraftKey, row.id)
            setCreating(false)
            return row
          }}
        />
      )}

      {editing && (
        <TechniqueFormDialog
          open
          headline="编辑技巧"
          initial={editing}
          submitLabel="保存"
          onClose={() => setEditing(null)}
          onSubmit={async (data) => {
            const row = await run(() => app.db.techniques.update(editing.id, data), '已保存')
            if (!row) return // 失败：弹窗保留
            app.mergeTechnique(row)
            setEditing(null)
            return row
          }}
        />
      )}

      {confirmDialog}
    </>
  )
}