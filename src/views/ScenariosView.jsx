import { useMemo, useState } from 'react'
import { useApp, useAsync } from '../lib/store.jsx'
import { Button, Card, Empty, useConfirm } from '../ui/index.jsx'
import { TagFormDialog } from '../components/TagFormDialog.jsx'
import { InfoHint } from '../ui/business.jsx'
import { labelsOf } from '../lib/tech-domain.js'
import { tagGroupsOf } from '../lib/tag-groups.js'

export default function ScenariosView({ navigate, goLeaderboard }) {
  const app = useApp()
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState(null)
  const [showAllScenarios, setShowAllScenarios] = useState(false)
  const [confirm, confirmDialog, alert] = useConfirm()

  const usage = useAsync(() => app.db.tags.usage(), [app.version])
  const usageMap = useMemo(
    () => new Map((usage.data || []).map((u) => [u.id, u.usage_count])),
    [usage.data],
  )

  /** 现有分组列表（域内）：两处标签表单共用同一份口径 */
  const groups = useMemo(() => tagGroupsOf(app.tags), [app.tags])

  /** 分组视图：组排序 = 组内最小 sort_order（与全站标签选择器（TagSelector）一致）；组内按 sort_order → label */
  const tagGroups = useMemo(() => {
    const map = new Map()
    for (const t of app.tags) {
      const g = t.grp || '其他'
      if (!map.has(g)) map.set(g, [])
      map.get(g).push(t)
    }
    return [...map.entries()]
      .map(([grp, list]) => ({
        grp,
        tags: [...list].sort(
          (a, b) => (a.sort_order ?? 100) - (b.sort_order ?? 100) || a.label.localeCompare(b.label, 'zh-Hans-CN'),
        ),
      }))
      .sort(
        (a, b) =>
          Math.min(...a.tags.map((t) => t.sort_order ?? 100)) -
            Math.min(...b.tags.map((t) => t.sort_order ?? 100)) ||
          a.grp.localeCompare(b.grp, 'zh-Hans-CN'),
      )
  }, [app.tags])

  const scenarios = useMemo(
    () => [...app.scenarioStats].sort((a, b) => b.battles - a.battles),
    [app.scenarioStats],
  )

  async function run(fn, okMessage) {
    try {
      await fn()
      if (okMessage) app.toast(okMessage, 'success')
      app.bump()
      return true
    } catch (err) {
      app.reportError(err, { action: err?.code === '23503' ? 'deleteTag' : undefined })
      return false
    }
  }

  return (
    <>
      <Card variant="outlined">
        <div className="m3-card__head">
          <div>
            <h2 className="md-typescale-title-medium" style={{ margin: 0 }}>
              打过的场景
              {scenarios.length > 0 && (
                <span className="scenario-count">{scenarios.length}</span>
              )}
            </h2>
          </div>
        </div>

        {!scenarios.length ? (
          <Empty title="还没有任何场景">
            去「竞技场」打一场，选中的标签组合就会变成一个场景。
          </Empty>
        ) : (
          <>
            {/* MD3 list：整行可点（去排行榜），trailing 图标去对战。
                不再用 chip —— chip 宽度随内容伸缩，做列表会参差不齐且右侧留大片空白。 */}
            <div className="scenario-list">
              {(showAllScenarios ? scenarios : scenarios.slice(0, 5)).map((s) => {
                const name = labelsOf(s.tag_ids, app.tagsById)
                return (
                  <div
                    key={s.scenario_key}
                    className="scenario-item"
                    role="button"
                    tabIndex={0}
                    onClick={() => goLeaderboard(s.tag_ids)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        goLeaderboard(s.tag_ids)
                      }
                    }}
                  >
                    <span className="scenario-item__main">
                      <span className="scenario-item__title">{name}</span>
                      <span className="scenario-item__meta">
                        {s.battles} 场对战 · {s.technique_count} 条技巧
                      </span>
                    </span>
                    {/* 用文字而非抽象图标：行末一个图形用户读不出「去对战」。
                        不足 2 条技巧时打不起来，不渲染入口（整行仍可点进排行榜）。 */}
                    {s.technique_count >= 2 && (
                      <Button
                        variant="text"
                        onClick={(e) => {
                          e.stopPropagation()
                          navigate('arena', { tags: s.tag_ids.join(',') })
                        }}
                      >
                        对战
                      </Button>
                    )}
                  </div>
                )
              })}
            </div>

            {scenarios.length > 5 && (
              <div className="scenario-more">
                <Button variant="text" onClick={() => setShowAllScenarios((v) => !v)}>
                  {showAllScenarios ? '收起' : `展开全部 ${scenarios.length} 个场景`}
                </Button>
              </div>
            )}
          </>
        )}
      </Card>

      <Card variant="outlined">
        <div className="m3-card__head">
          <div>
            <h2 className="md-typescale-title-medium" style={{ margin: 0 }}>
              标签（{app.tags.length} 个 · {tagGroups.length} 组）
              <InfoHint label="标签与用量">同组是并列选项，跨组组合成场景（场景不用提前建，对战选过就自动出现）。「用量」= 被多少场对战用到。</InfoHint>
            </h2>
          </div>
          <Button variant="filled" icon="add" onClick={() => setAdding(true)}>
            添加标签
          </Button>
        </div>

        {!app.tags.length ? (
          <Empty title="还没有标签">
            点右上角「添加标签」建第一个；竞技场的标签选择区会按分组显示。
          </Empty>
        ) : (
          <div className="tag-group-blocks">
            {tagGroups.map(({ grp, tags: list }) => (
              <div key={grp} className="tag-group-block">
                <div className="tag-group-head">
                  <span className="tag-group-name">{grp}</span>
                  <span className="tag-group-count">{list.length} 个标签</span>
                </div>
                <div className="tag-group-body">
                  {list.map((t) => (
                    <div key={t.id} className="tag-item-row">
                      <div className="tag-item-main">
                        <span className="tag-item-label">{t.label}</span>
                        {(t.aliases?.length > 0 || t.id) && (
                          <span className="tag-item-support">
                            <code className="tag-item-id">{t.id}</code>
                            {t.aliases?.length > 0 && (
                              <span className="tag-item-alias" title="搜索别名（不参与场景键）">
                                {t.aliases.join('、')}
                              </span>
                            )}
                          </span>
                        )}
                      </div>
                      <span className="tag-item-usage" data-label="用量">用 {usageMap.get(t.id) ?? 0} 次</span>
                      <div className="btn-row tag-item-actions">
                        <Button variant="text" onClick={() => setEditing(t)}>
                          编辑
                        </Button>
                        <Button
                          variant="text"
                          danger
                          onClick={async () => {
                            const count = usageMap.get(t.id) ?? 0
                            if (count > 0) {
                              await alert({
                                title: '无法删除',
                                message: `「${t.label}」已经被 ${count} 条记录用到，不能删除。`,
                              })
                              return
                            }
                            const ok = await confirm({
                              title: `删除标签「${t.label}」？`,
                              message: '删除后不可恢复，但历史对战不受影响。',
                              confirmLabel: '删除',
                              danger: true,
                            })
                            if (ok) run(() => app.db.tags.remove(t.id), '标签已删除')
                          }}
                        >
                          删除
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {adding && (
        <TagFormDialog
          headline="添加标签"
          onClose={() => setAdding(false)}
          existingIds={app.tags.map((t) => t.id)}
          existingLabels={app.tags.map((t) => t.label)}
          groups={groups}
          onSubmit={async (data) => {
            const ok = await run(() => app.db.tags.create(data), '标签已添加')
            if (!ok) return false // 失败：弹窗保留
            setAdding(false)
            return true
          }}
        />
      )}

      {editing && (
        <TagFormDialog
          headline={`编辑标签「${editing.label}」`}
          tag={editing}
          onClose={() => setEditing(null)}
          existingIds={app.tags.map((t) => t.id)}
          existingLabels={app.tags.filter((t) => t.id !== editing.id).map((t) => t.label)}
          groups={groups}
          onSubmit={async (data) => {
            const ok = await run(() => app.db.tags.update(editing.id, data), '标签已更新')
            if (!ok) return false // 失败：弹窗保留
            setEditing(null)
            return true
          }}
        />
      )}
      {confirmDialog}
    </>
  )
}