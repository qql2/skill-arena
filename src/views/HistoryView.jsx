/**
 * 对战记录（battles 的只读账本 + 少量维护动作）
 * ---------------------------------------------------------------------------
 * 每行就是一场对决：场景 + A vs B + 谁赢了 + 备注。
 * 改判（换胜负）和删除都会触发数据库重算该场景的 Elo 积分。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { useApp, useAsync } from '../lib/store.jsx'
import { Button, Card, Empty, Loading, MenuButton, Select, TextField, useConfirm } from '../ui/index.jsx'
import { TagSelector } from '../components/TagSelector.jsx'
import { labelsOf } from '../lib/tech-domain.js'
import { BATTLE_RESULT } from '../db/normalize.js'
import { friendlyDate, todayIso } from '../lib/format.js'
import { classNames } from '../lib/format.js'

const RESULT_OPTIONS = [
  { value: BATTLE_RESULT.a, label: 'A 胜' },
  { value: BATTLE_RESULT.b, label: 'B 胜' },
]

export default function HistoryView({ route }) {
  const app = useApp()
  const fileRef = useRef(null)
  const [confirm, confirmDialog] = useConfirm()

  const [techniqueId, setTechniqueId] = useState('')
  const [tagIds, setTagIds] = useState([])
  const [result, setResult] = useState('')
  const [keyword, setKeyword] = useState('')
  const [limit, setLimit] = useState(100)
  const [busy, setBusy] = useState(false)
  // 筛选区默认收起（移动端筛选区占 2.5 屏；展开状态本机记忆，桌面端同样适用）
  const [showFilters, setShowFilters] = useState(() => localStorage.getItem('tt_filters_open') === '1')

  function toggleFilters() {
    setShowFilters((v) => {
      localStorage.setItem('tt_filters_open', v ? '0' : '1')
      return !v
    })
  }

  useEffect(() => {
    const fromRoute = route.params.get('technique')
    setTechniqueId(fromRoute || '')
    // 从详情弹窗「查看记录」跳进来时自动展开筛选，让用户看见生效中的条件
    if (fromRoute) {
      setShowFilters(true)
      localStorage.setItem('tt_filters_open', '1')
    }
  }, [route])

  const scenarioKey = tagIds.length ? app.db.scenarioKeyOf(tagIds) : undefined

  const rows = useAsync(
    () =>
      app.db.battles.list({
        techniqueId: techniqueId || undefined,
        scenarioKey,
        limit,
      }),
    [app.version, techniqueId, scenarioKey, limit],
  )

  const filtered = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    return (rows.data || []).filter((r) => {
      if (result && r.result !== result) return false
      if (q) {
        const hay = `${r.a?.name || ''} ${r.b?.name || ''} ${r.note || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [rows.data, result, keyword])

  const dayTotals = useMemo(() => {
    const map = new Map()
    for (const r of filtered) {
      const d = String(r.occurred_on).slice(0, 10)
      if (!map.has(d)) map.set(d, { battles: 0 })
      map.get(d).battles += 1
    }
    return map
  }, [filtered])

  async function run(fn, okMessage) {
    setBusy(true)
    try {
      await fn()
      if (okMessage) app.toast(okMessage, 'success')
      app.bump()
    } catch (err) {
      app.reportError(err)
    } finally {
      setBusy(false)
    }
  }

  async function handleExport() {
    setBusy(true)
    try {
      const payload = await app.db.exportAll()
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `ttarena-${todayIso()}.json`
      a.click()
      URL.revokeObjectURL(url)
      app.toast('已导出 JSON 备份', 'success')
    } catch (err) {
      app.reportError(err)
    } finally {
      setBusy(false)
    }
  }

  async function handleImport(file) {
    setBusy(true)
    try {
      const text = await file.text()
      const payload = JSON.parse(text)
      // 数据库模式导出 format=skillarena，本地模式 format=ttarena（历史值）：两种都收
      if (!payload || !['skillarena', 'ttarena'].includes(payload.format)) {
        throw new Error('这个文件不是 Skill Arena 的备份（缺少 format 标记）')
      }
      const counts = await app.db.importAll(payload)
      app.toast(
        `导入完成：技巧 ${counts.techniques || 0} · 对战 ${counts.battles || 0}（同 id 覆盖）`,
        'success',
      )
      app.bump()
    } catch (err) {
      app.reportError(err)
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const activeFilters = [techniqueId, tagIds.length, result, keyword.trim()].filter(Boolean).length

  return (
    <>
      <Card variant="outlined">
        <div className="m3-card__head">
          <div className="spacer" />
          <div className="btn-row">
            <Button variant="outlined" disabled={busy} onClick={handleExport}>
              导出 JSON
            </Button>
            <Button variant="outlined" disabled={busy} onClick={() => fileRef.current?.click()}>
              导入 JSON
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0]
                if (file) handleImport(file)
              }}
            />
            {app.db.wipe && (
              <Button
                variant="text"
                danger
                disabled={busy}
                onClick={async () => {
                  const ok = await confirm({
                    title: '清空本机数据？',
                    message: '技巧、标签、对战都会删掉，建议先导出备份。',
                    confirmLabel: '清空',
                    danger: true,
                  })
                  if (ok) run(() => app.db.wipe(), '本地数据已清空')
                }}
              >
                清空本地数据
              </Button>
            )}
          </div>
        </div>

        <div className="btn-row" style={{ marginBottom: showFilters ? 10 : 0 }}>
          <Button
            variant={activeFilters > 0 ? 'tonal' : 'outlined'}
            onClick={toggleFilters}
            title="展开/收起筛选条件"
          >
            筛选{activeFilters > 0 ? ` · ${activeFilters}` : ''}
          </Button>
          <span className="card-hint">
            显示 {filtered.length} 场
            {rows.data?.length >= limit ? `（已加载 ${limit} 场，可继续加载）` : ''}
          </span>
        </div>

        {showFilters && (
          <>
        <div className="field-row">
          <Select
            label="技巧（任一方）"
            value={techniqueId}
            onValueChange={setTechniqueId}
            options={[{ value: '', label: '全部技巧' }, ...app.techniques.map((t) => ({ value: t.id, label: t.name }))]}
          />
          <Select
            label="结果"
            value={result}
            onValueChange={setResult}
            options={[{ value: '', label: '全部' }, ...RESULT_OPTIONS]}
          />
          <TextField
            label="关键词（技巧 / 备注）"
            value={keyword}
            onValueChange={setKeyword}
            placeholder="例如：下旋"
          />
        </div>

        <div style={{ marginTop: 4 }}>
          <div className="md-typescale-body-small text-faint" style={{ marginBottom: 6 }}>按场景筛选（标签组合）</div>
          <TagSelector
            tags={app.tags}
            value={tagIds}
            onChange={setTagIds}
            multiple
            anyOption
            compact
            clearLabel="清空标签"
            ariaLabel="选择场景标签"
          />
          {tagIds.length > 0 && (
            <div className="md-typescale-body-small text-faint row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
              当前筛选场景：<strong>{labelsOf(tagIds, app.tagsById)}</strong>
            </div>
          )}
        </div>

        {activeFilters > 0 && (
          <div className="btn-row" style={{ marginTop: 10 }}>
            <Button
              variant="outlined"
              onClick={() => {
                setTechniqueId('')
                setTagIds([])
                setResult('')
                setKeyword('')
              }}
            >
              清空全部筛选
            </Button>
          </div>
        )}
          </>
        )}
      </Card>

      <Card variant="outlined">
        {rows.loading && !rows.data && <Loading />}
        {!rows.loading && !filtered.length && (
          <Empty title="还没有对战记录">
            {activeFilters ? '换个筛选条件试试。' : '去「竞技场」打第一场。'}
          </Empty>
        )}

        {filtered.length > 0 && (
          <div className="scroll-x">
            <table className="m3-data-table table-cards">
              <thead>
                <tr>
                  <th>日期</th>
                  <th>场景</th>
                  <th>对决</th>
                  <th>胜者</th>
                  <th>备注</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => {
                  const day = String(r.occurred_on).slice(0, 10)
                  const totals = dayTotals.get(day)
                  const aWon = r.result === BATTLE_RESULT.a
                  const bWon = r.result === BATTLE_RESULT.b
                  return (
                    <tr key={r.id} className="hist-row">
                      {/* 移动端（≤720）：.hist-* 结构重排为紧凑卡片；桌面端各 td 仍按原表格列渲染 */}
                      <td style={{ whiteSpace: 'nowrap' }} data-label="日期">
                        <span className="hist-day">{friendlyDate(day)}</span>
                        {totals && totals.battles > 1 && (
                          <span className="hist-day-count">{totals.battles} 场/天</span>
                        )}
                      </td>
                      <td className="col-scenario" data-label="场景">
                        <span className="hist-scenario">{labelsOf(r.tag_ids, app.tagsById)}</span>
                      </td>
                      <td className="col-matchup">
                        <div className="hist-matchup">
                          <span className={classNames('hist-side', aWon && 'win')}>
                            <button
                              type="button"
                              className="tech-link"
                              disabled={!r.a}
                              onClick={() => r.a && app.openTechnique(r.a.id)}
                            >
                              {r.a?.name || '（技巧已删）'}
                            </button>
                          </span>
                          <span className="hist-vs">vs</span>
                          <span className={classNames('hist-side', bWon && 'win')}>
                            <button
                              type="button"
                              className="tech-link"
                              disabled={!r.b}
                              onClick={() => r.b && app.openTechnique(r.b.id)}
                            >
                              {r.b?.name || '（技巧已删）'}
                            </button>
                          </span>
                        </div>
                        {r.note && (
                          <div className="hist-note clamp-2">{r.note}</div>
                        )}
                      </td>
                      <td data-label="胜者">
                        <MenuButton
                          label={r.result === BATTLE_RESULT.a ? 'A 胜' : 'B 胜'}
                          ariaLabel="改判或删除这场对战"
                          disabled={busy}
                          items={[
                            ...RESULT_OPTIONS.map((o) => ({
                              id: o.value,
                              label: `改判为 ${o.label}`,
                              selected: o.value === r.result,
                            })),
                            { id: '__delete', label: '删除这场', danger: true },
                          ]}
                          onSelect={async (v) => {
                            if (v === '__delete') {
                              const ok = await confirm({
                                title: '删除这场对战？',
                                message: '该场景的积分会自动重算。',
                                confirmLabel: '删除',
                                danger: true,
                              })
                              if (ok) run(() => app.db.battles.remove(r.id), '已删除，积分已重算')
                              return
                            }
                            run(() => app.db.battles.setResult(r.id, v), '已改判，积分已重算')
                          }}
                        />
                      </td>
                      <td className="col-note" data-label="备注">
                        <div className="clamp-2" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontSize: 13 }}>
                          {r.note || '—'}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {rows.data?.length >= limit && (
          <div className="btn-row" style={{ justifyContent: 'center', marginTop: 12 }}>
            <Button variant="outlined" disabled={busy} onClick={() => setLimit((n) => n + 200)}>
              加载更多
            </Button>
          </div>
        )}
      </Card>
      {confirmDialog}
    </>
  )
}
