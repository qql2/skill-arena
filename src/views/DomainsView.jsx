/**
 * 知识库页：查看 / 创建 / 归档各个知识库（domain）。
 * 排行榜、竞技场、技巧、场景都在「当前域」上下文中运作，本页负责域本身的管理。
 */

import { useState } from 'react'
import { useApp, useAsync } from '../lib/store.jsx'
import { Button, Card, TextField } from '../ui/index.jsx'
import { UI_EXAMPLES } from '../lib/presets.js'
import { track } from '../lib/analytics.js'

function slugify(name) {
  const trimmed = String(name || '').trim().toLowerCase()
  if (/^[a-z][a-z0-9_]*$/.test(trimmed)) return trimmed
  // 中文等非 slug 字符：给一个稳定的随机 fallback，用户也可在高级选项里手填
  return `kb_${Math.random().toString(36).slice(2, 8)}`
}

export default function DomainsView({ navigate }) {
  const app = useApp()
  const { data: list, loading } = useAsync(() => (app.db ? app.db.domains.list() : []), [app.version])
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState({ name: '', emoji: '🏆', description: '' })
  const [busy, setBusy] = useState(false)

  const create = async (e) => {
    e.preventDefault()
    if (!form.name.trim() || busy) return
    setBusy(true)
    try {
      const row = await app.db.domains.create({
        id: slugify(form.name),
        name: form.name.trim(),
        emoji: form.emoji || '🏆',
        description: form.description.trim() || null,
      })
      track('domain_create', { domainId: row.id })
      await app.reloadDomains()
      app.bump()
      setCreating(false)
      setForm({ name: '', emoji: '🏆', description: '' })
      app.toast(`知识库「${row.name}」已创建`)
      app.switchDomain(row.id)
      navigate('leaderboard')
    } catch (err) {
      app.reportError(err, '创建知识库失败')
    } finally {
      setBusy(false)
    }
  }

  const toggleActive = async (d) => {
    try {
      await app.db.domains.update(d.id, { isActive: !d.isActive })
      await app.reloadDomains()
      app.bump()
      if (d.isActive && app.domainId === d.id) {
        const rest = (list || []).filter((x) => x.id !== d.id && x.isActive)
        app.switchDomain(rest[0]?.id || null)
      }
      app.toast(d.isActive ? `「${d.name}」已归档` : `「${d.name}」已恢复`)
    } catch (err) {
      app.reportError(err, '操作失败')
    }
  }

  const domains = list || []

  return (
    <div className="view">
      <div className="view-head">
        <p className="view-sub">每个知识库有独立的技巧、场景与排行榜；顶栏可随时切换。</p>
        <Button variant="filled" icon={creating ? undefined : 'add'} onClick={() => setCreating((v) => !v)}>
          {creating ? '收起' : '新建知识库'}
        </Button>
      </div>

      {creating && (
        <form onSubmit={create}>
          <Card variant="outlined">
            <h3 className="md-typescale-title-medium" style={{ marginTop: 0 }}>新建知识库</h3>
            <div className="form-grid">
              <TextField
                label="名称"
                value={form.name}
                onValueChange={(v) => setForm((f) => ({ ...f, name: v }))}
                placeholder={UI_EXAMPLES.newDomainPlaceholder}
              />
              <TextField
                label="图标"
                value={form.emoji}
                onValueChange={(v) => setForm((f) => ({ ...f, emoji: v }))}
                maxLength={4}
              />
            </div>
            <TextField
              label="描述"
              value={form.description}
              onValueChange={(v) => setForm((f) => ({ ...f, description: v }))}
              placeholder="一句话说明这个知识库对比什么"
            />
            <div className="btn-row" style={{ marginTop: 8 }}>
              <Button variant="filled" type="submit" loading={busy} disabled={!form.name.trim()}>
                {busy ? '创建中…' : '创建并进入'}
              </Button>
            </div>
          </Card>
        </form>
      )}

      {loading && (
        <Card variant="outlined">
          <span className="hint">加载中…</span>
        </Card>
      )}

      <div className="domain-grid">
        {domains.map((d) => (
          <Card
            key={d.id}
            variant="outlined"
            className={`domain-card ${d.isActive ? '' : 'archived'}`}
          >
            <div className="domain-card-head">
              <span className="domain-emoji">{d.emoji}</span>
              <div className="domain-card-title">
                <strong>{d.name}</strong>
                {/* 本地模式顶栏已有「数据只存在这台设备」通知，卡片再写一遍是同一句话 */}
                {app.db?.mode !== 'local' && <span className="hint">{d.description || d.id}</span>}
              </div>
              {!d.isActive && <span className="m3-badge m3-badge--neutral">已归档</span>}
              {d.isActive && app.domainId === d.id && <span className="m3-badge m3-badge--ok">当前</span>}
            </div>
            <div className="domain-stats">
              <span>🛠 {d.techniqueCount} 技巧</span>
              <span>⚔️ {d.battleCount} 对战</span>
              <span>🏷 {d.tagCount} 标签</span>
            </div>
            <div className="btn-row" style={{ marginTop: 10 }}>
              {d.isActive && app.domainId !== d.id && (
                <Button
                  variant="tonal"
                  onClick={() => {
                    app.switchDomain(d.id)
                    navigate('leaderboard')
                  }}
                >
                  进入
                </Button>
              )}
              <Button variant="text" onClick={() => toggleActive(d)}>
                {d.isActive ? '归档' : '恢复'}
              </Button>
            </div>
          </Card>
        ))}
      </div>

      {!loading && domains.length === 0 && (
        <Card variant="outlined">
          <h3 className="md-typescale-title-medium" style={{ marginTop: 0 }}>还没有知识库</h3>
          <p className="hint">{UI_EXAMPLES.firstDomainHint}</p>
        </Card>
      )}
    </div>
  )
}
