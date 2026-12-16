import { useEffect, useState } from 'react'
import { useApp } from '../lib/store.jsx'
import { Button, Dialog, useCompact } from '../ui/index.jsx'
import { ActionIllustration } from '../ui/illustrations.jsx'
import { ACTIONS, AI_IMAGES, illustrationEnabled, loadCustomIllustrations, resolveActionKey } from '../lib/illustration.js'
import { useTechniqueImages, resolveTechniqueImage } from '../lib/technique-images.js'
import { PartsChips } from '../ui/business.jsx'
import { labelsOf, expandToLeaves, dimExpectedOf, battleScenariosOf } from '../lib/tech-domain.js'
import { TechniqueForm } from './TechniqueForm.jsx'
import { ComposeEditorModal } from './ComposeEditorModal.jsx'
import { friendlyDate } from '../lib/format.js'

/** 技巧详情弹窗：查看 → 可直接编辑；内嵌最近战史，历史页可展开全部 */
/**
 * 动作插图：优先用用户自定义图片，否则用内置 SVG 线稿。
 * 单独成组件，是因为父组件在 tech 未加载时会提前 return，
 * hooks 放在父级会成为「条件调用」。
 */
function TechHero({ tech }) {
  const images = useTechniqueImages()
  const [custom] = useState(() => loadCustomIllustrations())
  // 技巧配图是用户自己传的，不受插图开关约束，有就展示
  // 云端图优先（网页选图与 AI 传的写的是同一张）；没有云端图才用本机那张
  const own = resolveTechniqueImage(tech, images)
  if (own) {
    return (
      <div className="td-hero td-hero--media">
        <img className="td-hero__img" src={own} alt={`${tech.name} 配图`} />
      </div>
    )
  }
  // 旧的 AI 插图仍在试水阶段：?art=1 或 localStorage 开关才显示
  const action = resolveActionKey(tech)
  if (!action || !illustrationEnabled()) return null
  // 三级回退：用户自定义 → 内置 AI 图 → SVG 线稿
  const url = custom[action] || AI_IMAGES[action]
  if (url) {
    return (
      <div className="td-hero">
        <img className="td-hero__img" src={url} alt={ACTIONS[action]?.label || '动作插图'} />
      </div>
    )
  }
  return (
    <div className="td-hero">
      <ActionIllustration action={action} size={132} />
    </div>
  )
}

export function TechniqueDetail({ id, onClose, navigate }) {
  const app = useApp()
  const compact = useCompact()
  const tech = app.techniquesById?.get(id) // Map 必须 .get，方括号恒 undefined
  const [editing, setEditing] = useState(false)
  const [editingParts, setEditingParts] = useState(false)
  const [battles, setBattles] = useState(null)
  const [busy, setBusy] = useState(false)
  const isCombo = expandToLeaves(id, app.parts, app.techniquesById).length > 0

  useEffect(() => {
    setEditing(false)
    setEditingParts(false)
    setBattles(null)
    let dead = false
    app.db.battles
      .list({ techniqueId: id, limit: 6 })
      .then((rows) => {
        if (!dead) setBattles(rows)
      })
      .catch(() => {
        if (!dead) setBattles([])
      })
    return () => {
      dead = true
    }
  }, [id, app.db])

  if (!tech) {
    return (
      <Dialog
        open
        headline="技巧详情"
        onClose={onClose}
        actions={
          <Button variant="text" onClick={onClose}>
            关闭
          </Button>
        }
      >
        <p className="card-hint">找不到该技巧，可能已被删除。</p>
      </Dialog>
    )
  }

  async function save(data) {
    setBusy(true)
    try {
      // reload 是无参全量重拉，之前把 update 塞进参数里从未执行 = 详情内编辑从未写库！
      const row = await app.db.techniques.update(id, data)
      if (row) app.mergeTechnique(row)
      app.toast('已保存', 'success')
      app.bump()
      setEditing(false)
      return row
    } catch (err) {
      app.reportError(err, { action: 'updateTechnique' })
      return null
    } finally {
      setBusy(false)
    }
  }

  const sourceIsLink = /^https?:\/\//.test(tech.source || '')

  return (
    <Dialog
      open
      fullscreen
      headline="技巧详情"
      onClose={onClose}
      primaryAction={
        !editing && (
          <Button variant="text" onClick={() => setEditing(true)}>
            编辑
          </Button>
        )
      }
      actions={
        // 这三个是详情页的出口，固定在 actions 区：内容再长也不会被滚走
        !editing && (
          <>
            <Button variant="text" onClick={() => navigate('history', { technique: id })}>
              全部对战历史
            </Button>
            <Button variant="filled" icon="edit" onClick={() => setEditing(true)}>
              编辑
            </Button>
          </>
        )
      }
    >
      {editing ? (
        <TechniqueForm
          initial={tech}
          onSubmit={save}
          onCancel={() => setEditing(false)}
          submitLabel={busy ? '保存中…' : '保存修改'}
        />
      ) : (
        <>
          <h3 className="td-title">
            {tech.name}
            {!tech.is_active && <span className="m3-badge m3-badge--neutral">已归档</span>}
          </h3>

          <TechHero tech={tech} />

          <div className="td-grid">
            {tech.detail && (
              <div className="td-item">
                <div className="td-label">可执行要点</div>
                <div className="td-value">{tech.detail}</div>
              </div>
            )}
            {tech.problem && (
              <div className="td-item">
                <div className="td-label">解决什么问题</div>
                <div className="td-value">{tech.problem}</div>
              </div>
            )}
            {tech.source && (
              <div className="td-item">
                <div className="td-label">来源</div>
                <div className="td-value">
                  {sourceIsLink ? (
                    <a href={tech.source} target="_blank" rel="noreferrer" style={{ wordBreak: 'break-all' }}>
                      {tech.source}
                    </a>
                  ) : (
                    tech.source
                  )}
                </div>
              </div>
            )}
            {tech.note && (
              <div className="td-item">
                <div className="td-label">备注</div>
                <div className="td-value" style={{ whiteSpace: 'pre-wrap' }}>{tech.note}</div>
              </div>
            )}
            {tech.expected_tags?.length > 0 && (
              <div className="td-item">
                <div className="td-label">预计适用场景</div>
                <div className="td-value">
                  {dimExpectedOf(tech, app.tagsById)}
                  <p className="td-hint">
                    顿号 = 同维度任一命中 · 间隔号 = 跨维度都需命中 · 技巧多出的维度约束视为属于别的场景，抽取时会避开
                  </p>
                </div>
              </div>
            )}
            {battleScenariosOf(id, app.techScenarios, app.tagsById).length > 0 && (
              <div className="td-item">
                <div className="td-label">已应用场景（实战记录）</div>
                <div style={{ display: 'grid', gap: 4 }}>
                  {battleScenariosOf(id, app.techScenarios, app.tagsById).map((s) => (
                    <div key={s.key || s.text} style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                      <span>{s.text}</span>
                      <span style={{ color: 'var(--md-sys-color-outline)', flexShrink: 0 }}>
                        {s.battles}战 {s.wins}胜{s.losses}负
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {tech.is_active !== false && (
            <PartsChips
              parent={tech}
              parts={app.parts}
              techniquesById={app.techniquesById}
              onOpen={(cid) => app.openTechnique(cid)}
            />
          )}

          {(isCombo || (compact && !editing)) && (
            <div className="btn-row" style={{ marginTop: 4 }}>
              {isCombo && (
                <Button variant="outlined" onClick={() => setEditingParts(true)}>
                  编辑成分
                </Button>
              )}
              {compact && !editing && (
                <Button variant="text" onClick={() => navigate('history', { technique: id })}>
                  全部对战历史
                </Button>
              )}
            </div>
          )}

          <div className="td-section-title">最近对战</div>
          {battles === null && <p className="card-hint">加载中…</p>}
          {battles?.length === 0 && <p className="card-hint">还没有对战记录。</p>}
          {battles?.length > 0 && (
            <div className="td-battles">
              {battles.map((r) => (
                <div className="td-battle" key={r.id}>
                  <div className="td-battle-line">
                    <span className={r.result === 'a' ? 'winner-mark-inline' : ''}>
                      {r.result === 'a' ? '🏆 ' : ''}
                      {r.a?.name || '（技巧已删）'}
                    </span>
                    <span style={{ color: 'var(--md-sys-color-outline)', margin: '0 6px' }}>vs</span>
                    <span className={r.result === 'b' ? 'winner-mark-inline' : ''}>
                      {r.result === 'b' ? '🏆 ' : ''}
                      {r.b?.name || '（技巧已删）'}
                    </span>
                  </div>
                  <div className="td-battle-meta">
                    {labelsOf(r.tag_ids, app.tagsById)} · {friendlyDate(r.occurred_on)}
                    {r.note ? ` · ${r.note}` : ''}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {editingParts && tech && (
        <ComposeEditorModal
          technique={tech}
          selected={(app.parts || []).filter((p) => p.parent_id === id).map((p) => p.child_id)}
          onClose={() => setEditingParts(false)}
          onSave={async (childIds) => {
            setBusy(true)
            try {
              await app.db.techniques.setParts(id, childIds)
              app.toast('组合已更新', 'success')
              setEditingParts(false)
              await app.reload()
            } catch (err) {
              app.reportError(err, { action: 'setParts' })
            } finally {
              setBusy(false)
            }
          }}
        />
      )}
    </Dialog>
  )
}
