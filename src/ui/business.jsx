/**
 * 业务 UI 组件（MD3）—— 场景筛选、技巧列表、成功率条等
 * 纯数据变换在 src/lib/tech-domain.js，这里只管渲染
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { classNames, percent } from '../lib/format.js'
import { labelsOf, expandToLeaves } from '../lib/tech-domain.js'
import { useTechniqueImages, resolveTechniqueImage } from '../lib/technique-images.js'
import { Button, Dialog, Icon, LinearProgress, MenuButton, TextField } from './index.jsx'

/* ------------------------------------------------------------------ 说明入口 */

/**
 * 问号说明：MD3 用 Dialog 承载富文本规则说明，不用 hover 浮层
 * （移动端 hover 不可用，且浅层浮层容易被误触关掉）
 */
export function InfoHint({ children, label = '说明' }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className="m3-info-btn"
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
      >
        ?
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        headline={label}
        actions={
          <Button variant="text" onClick={() => setOpen(false)}>
            知道了
          </Button>
        }
      >
        <div className="stack-tight md-typescale-body-medium">{children}</div>
      </Dialog>
    </>
  )
}

/* ------------------------------------------------------------------ 芯片 */

/**
 * 标签名里与搜索词重合的那一段高亮。
 * 搜索支持连写中文（「反手拉下」命中「反手」「拉下旋」两个标签），所以不是按词切，
 * 而是取标签名与查询的最长公共子串：反手 → 整段，拉下旋 → 只亮「拉下」。
 */
function splitHighlight(text, query) {
  const label = String(text ?? '')
  const q = String(query || '')
    .toLowerCase()
    .replace(/\s+/g, '')
  if (!q) return null
  const lower = label.toLowerCase()
  let bestLen = 0
  let bestStart = -1
  for (let i = 0; i < lower.length; i += 1) {
    for (let j = i + bestLen + 1; j <= lower.length; j += 1) {
      const sub = lower.slice(i, j)
      if (!q.includes(sub)) break
      bestLen = sub.length
      bestStart = i
    }
  }
  // 多字查询只亮一个字符等于没亮，宁可不亮
  if (bestLen < 1 || (bestLen < 2 && q.length > 1)) return null
  return [
    { text: label.slice(0, bestStart), hit: false },
    { text: label.slice(bestStart, bestStart + bestLen), hit: true },
    { text: label.slice(bestStart + bestLen), hit: false },
  ].filter((p) => p.text)
}

/**
 * MD3 chip：标准 32dp / 紧凑 28dp、8dp 圆角、选中填充 secondary-container 并显示勾选。
 * highlight：搜索词命中处高亮；active：键盘高亮（不是选中态）。
 */
export function Chip({
  label,
  selected,
  onClick,
  tone = 'default',
  size = 'md',
  count,
  title,
  highlight = '',
  active = false,
  ...rest
}) {
  const parts = splitHighlight(label, highlight)
  return (
    <button
      type="button"
      className={classNames(
        'm3-chip',
        size === 'sm' && 'm3-chip--sm',
        tone === 'any' && 'm3-chip--any',
        active && 'is-active',
      )}
      aria-pressed={!!selected}
      onClick={onClick}
      title={title}
      {...rest}
    >
      {selected && <Icon name="check" size={size === 'sm' ? 14 : 16} />}
      <span className="m3-chip__label">
        {parts
          ? parts.map((p, i) =>
              p.hit ? (
                <mark key={i} className="m3-chip__hit">
                  {p.text}
                </mark>
              ) : (
                <span key={i}>{p.text}</span>
              ),
            )
          : label}
      </span>
      {count != null && <span className="m3-chip__count">{count}</span>}
    </button>
  )
}

/* ------------------------------------------------------------------ 常用场景 */

/** 用过的场景，一键选中（用得越多排越前） */
export function ScenarioQuickPicks({ scenarioStats, tagsById, selected, onPick, limit = 8 }) {
  const items = useMemo(
    () => [...scenarioStats].sort((a, b) => b.attempts - a.attempts).slice(0, limit),
    [scenarioStats, limit],
  )
  if (!items.length) return null

  return (
    <div>
      <div className="md-typescale-label-medium text-faint" style={{ marginBottom: 6 }}>
        常用场景（一键选中）
      </div>
      <div className="row-wrap">
        {items.map((s) => {
          const on =
            s.tag_ids.length === selected.length && s.tag_ids.every((id) => selected.includes(id))
          return (
            <Chip
              key={s.scenario_key}
              label={labelsOf(s.tag_ids, tagsById)}
              count={s.attempts}
              selected={on}
              onClick={() => onPick(s.tag_ids)}
            />
          )
        })}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ 组合成分 */

/** 组合成分行：显示一条组合技巧由哪些（叶子）技巧组成，成分名可点开详情 */
export function PartsChips({ parent, parts, techniquesById, onOpen, compact = false }) {
  const leafIds = expandToLeaves(parent.id, parts, techniquesById)
  if (!leafIds.length) return null

  return (
    <div className={classNames('row-wrap', compact && 'parts-compact')} style={{ rowGap: 4 }}>
      <span className="md-typescale-label-small text-faint">组合成分</span>
      {leafIds.map((cid) => {
        const child = techniquesById?.get(cid)
        if (!child) return null
        return (
          <button
            key={cid}
            type="button"
            className="m3-link"
            title="查看技巧详情"
            onClick={() => onOpen?.(cid)}
          >
            {child.name}
          </button>
        )
      })}
    </div>
  )
}

/* ------------------------------------------------------------------ 状态标记 */

export function ResultBadge({ result }) {
  const tone =
    result === 'success' ? 'ok' : result === 'fail' ? 'bad' : 'neutral'
  const text = result === 'success' ? '成功' : result === 'fail' ? '失败' : '无记录'
  return <span className={`m3-badge m3-badge--${tone}`}>{text}</span>
}

/** 成功率条：MD3 linear progress + 数值标签 */
export function RateBar({ successes, attempts, showText = true }) {
  const ok = Number(successes) || 0
  const rate = attempts > 0 ? ok / attempts : 0

  return (
    <div className="stack-tight" style={{ gap: 6 }}>
      {showText && (
        <div className="row md-typescale-body-small text-muted">
          <span>成功率</span>
          <span className="spacer tabular">
            {attempts > 0 ? `${percent(rate)}（${ok}/${attempts}）` : '—'}
          </span>
        </div>
      )}
      <LinearProgress value={attempts > 0 ? rate : 0} label="成功率" />
    </div>
  )
}

/* ------------------------------------------------------------------ 排序 */

/** 排序控件：MD3 菜单按钮（菜单项带选中态），替代原生 select */
export function SortControl({ value, onChange, options, label = '排序' }) {
  const current = options.find((o) => o.id === value)
  return (
    <span className="m3-sort-control">
      {label && <span className="md-typescale-body-small text-faint">{label}</span>}
      <MenuButton
        label={current?.label || label}
        ariaLabel={`${label}：${current?.label || ''}`}
        items={options.map((o) => ({ id: o.id, label: o.label, selected: o.id === value }))}
        onSelect={onChange}
      />
    </span>
  )
}

/* ------------------------------------------------------------------ 搜索 */

/** 搜索引擎式搜索框：聚焦弹出下拉建议（最近搜索，输入时按包含过滤），点击建议即搜，词可删 */
export function SearchWithRecent({
  value,
  onChange,
  onSubmit,
  recent = [],
  onRemoveRecent,
  placeholder = '搜索…',
  autoFocus = false,
}) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const boxRef = useRef(null)
  const kw = value.trim().toLowerCase()
  const suggestions = kw
    ? recent.filter((w) => w.toLowerCase().includes(kw) && w.toLowerCase() !== kw)
    : recent

  useEffect(() => {
    setActive(-1)
  }, [kw, open])

  const choose = (w) => {
    onChange(w)
    setOpen(false)
    onSubmit?.()
  }

  useEffect(() => {
    if (!open) return undefined
    const onDocDown = (e) => {
      if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocDown)
    return () => document.removeEventListener('mousedown', onDocDown)
  }, [open])

  return (
    <div className="m3-search" ref={boxRef}>
      <TextField
        label={placeholder}
        value={value}
        autoFocus={autoFocus}
        onValueChange={(v) => {
          onChange(v)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && open && suggestions.length) {
            e.preventDefault()
            setActive((i) => (i + 1) % suggestions.length)
            return
          }
          if (e.key === 'ArrowUp' && open && suggestions.length) {
            e.preventDefault()
            setActive((i) => (i <= 0 ? suggestions.length - 1 : i - 1))
            return
          }
          if (e.key === 'Enter') {
            e.preventDefault()
            if (open && active >= 0 && suggestions[active]) {
              choose(suggestions[active])
              return
            }
            setOpen(false)
            onSubmit?.()
          } else if (e.key === 'Escape') {
            setOpen(false)
          }
        }}
      />
      {open && suggestions.length > 0 && (
        <div className="m3-search__drop" role="listbox" aria-label="搜索建议">
          {suggestions.map((w, i) => (
            <div
              key={w}
              role="option"
              aria-selected={active === i}
              tabIndex={-1}
              className={classNames('m3-search__item', active === i && 'is-active')}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => {
                e.preventDefault()
                choose(w)
              }}
            >
              <Icon name="search" size={18} />
              <span className="m3-search__word">{w}</span>
              {onRemoveRecent && (
                <button
                  type="button"
                  className="m3-search__remove"
                  aria-label={`删除搜索词 ${w}`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    onRemoveRecent(w)
                  }}
                >
                  <Icon name="close" size={16} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ 技巧列表 */

/**
 * 通用技巧选择列表（切换弹窗 / 组合弹窗 / 成分编辑共用）。
 * 行 = 名字 + 详情按钮 + 排序字段值 + 额外信息 + 选择标记。
 */
export function TechniqueListPanel({
  items,
  sortKey = 'default',
  onToggle,
  selectedIds = [],
  statsMap,
  dateOf,
  metaOf,
  showSortValue = true,
  emptyText = '没有匹配的技巧。',
  badgesOf,
  expectedTagsOf,
  subOf,
  actionsOf,
  rowClassOf,
  unconstrained = false,
}) {
  // 技巧配图（云端优先，本机兜底）：缩略图作为名字前的内联元素，无图的行不占位、文字起点与有图行一致
  const images = useTechniqueImages()

  if (!items.length) {
    return <p className="md-typescale-body-medium text-faint">{emptyText}</p>
  }

  const sortValueOf = (t) => {
    if (!showSortValue) return ''
    if (sortKey === 'recent') return dateOf ? dateOf(t) : ''
    const s = statsMap?.get(t.id)
    if (sortKey === 'rating' || sortKey === 'smart') {
      const rv = s ? (s.overall_rating ?? s.rating) : null
      return rv != null ? `${rv} 分` : '未出战'
    }
    if (sortKey === 'battles') return s ? `${s.battles} 战` : '0 战'
    return ''
  }

  return (
    <div className={classNames('m3-list', unconstrained && 'm3-list--free')}>
      {items.map((t) => {
        const on = selectedIds.includes(t.id)
        const extra = metaOf ? metaOf(t) : ''
        const sortVal = sortValueOf(t)
        const badges = badgesOf?.(t)
        const expectedLabels = expectedTagsOf?.(t) || []
        const sub = subOf?.(t)
        const actions = actionsOf?.(t)
        const metaParts = [sortVal, extra, on ? '已选' : ''].filter(Boolean)

        return (
          <div
            role="button"
            tabIndex={0}
            key={t.id}
            className={classNames('m3-list__row', rowClassOf?.(t), on && 'is-selected')}
            onClick={() => onToggle?.(t)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onToggle?.(t)
              }
            }}
          >
            <div className="m3-list__main">
              <div className="row" style={{ gap: 6 }}>
                {resolveTechniqueImage(t, images) && (
                  <img
                    className="m3-list__thumb"
                    src={resolveTechniqueImage(t, images)}
                    alt=""
                    loading="lazy"
                  />
                )}
                <span className="m3-list__title">{t.name}</span>
                {badges}
                {on && <Icon name="check" size={18} />}
              </div>

              {metaParts.length > 0 && (
                <div className="md-typescale-body-small text-faint tabular">
                  {metaParts.join(' · ')}
                </div>
              )}

              {expectedLabels.length > 0 && (
                <div className="row-wrap" style={{ gap: 4, marginTop: 2 }}>
                  <span className="md-typescale-label-small text-faint">预计适用</span>
                  {expectedLabels.map((label) => (
                    <span key={label} className="m3-tag">
                      {label}
                    </span>
                  ))}
                </div>
              )}

              {sub && <div className="md-typescale-body-small text-muted">{sub}</div>}
            </div>

            <div className="m3-list__actions" onClick={(e) => e.stopPropagation()}>
              {actions}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/**
 * 双败排除 / 组合避让的管理入口。
 * 从 ScenarioFilter 抽出来：这两个只跟「抽卡」有关，排行榜用不到，
 * 留在筛选器里会让它同时承担选择和抽卡状态两种职责。
 *
 * 2026-12-11 改版面：以前两个名单全平铺在对战卡上方。实测「排除 10 条 + 避让 18 对」
 * 就是 4 屏 chip 墙（390 视口下页面高 2656px），A/B 卡被挤到首屏之外。
 * 现在常态只占一行摘要，点「管理」进全屏对话框看名单：
 *   · 名单用列表行而不是 chip —— 技巧名可换行不挤压，动作是 48dp 文字按钮（原来 20dp 的 × 不够点）
 *   · 一个场景的排除/避让本来就可能上百条，列表限高滚动，标题带条数
 */
export function RecoveryPanel({
  excludedRows = [],
  onRemoveExcluded,
  pairRows = [],
  onRemovePairFlag,
}) {
  const [open, setOpen] = useState(false)
  if (!excludedRows.length && !pairRows.length) return null

  const summary = [
    excludedRows.length ? `已排除 ${excludedRows.length} 条` : '',
    pairRows.length ? `已避让 ${pairRows.length} 对` : '',
  ]
    .filter(Boolean)
    .join(' · ')

  const close = () => setOpen(false)

  return (
    <>
      <button
        type="button"
        className="recovery-summary"
        aria-haspopup="dialog"
        title="查看并撤销本场景的排除与避让"
        onClick={() => setOpen(true)}
      >
        <Icon name="block" size={18} />
        <span className="recovery-summary__text">{summary}</span>
        <span className="recovery-summary__action">管理</span>
        <Icon name="chevron_right" size={18} />
      </button>

      {/* 全屏对话框必须条件挂载：FullScreenDialog 挂载即 showModal()，不认 open=false */}
      {open && (
        <Dialog
          open
          fullscreen
          headline="本场景的排除与避让"
          onClose={close}
          actions={
            <Button variant="text" onClick={close}>
              完成
            </Button>
          }
          primaryAction={
            <Button variant="text" onClick={close}>
              完成
            </Button>
          }
        >
          <div className="stack recovery-dialog">
            <p className="md-typescale-body-medium text-faint" style={{ margin: 0 }}>
              只对当前场景生效：排除 = 不再抽出；避让 = 这一对越避越多、越难抽到，判出胜负后自动清除。
            </p>

            {excludedRows.length > 0 && (
              <section className="stack-tight">
                <span className="md-typescale-title-small">已排除 · {excludedRows.length} 条</span>
                <div className="m3-list">
                  {excludedRows.map((row) => (
                    <div key={row.id} className="m3-list__row recovery-row">
                      <div className="m3-list__main">
                        <span className="m3-list__title">{row.name}</span>
                      </div>
                      <div className="m3-list__actions">
                        <Button
                          variant="text"
                          aria-label={`恢复 ${row.name}`}
                          onClick={() => onRemoveExcluded?.(row.id)}
                        >
                          恢复
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {pairRows.length > 0 && (
              <section className="stack-tight">
                <span className="md-typescale-title-small">已避让 · {pairRows.length} 对</span>
                <div className="m3-list">
                  {pairRows.map((row) => (
                    <div key={`${row.aId}:${row.bId}`} className="m3-list__row recovery-row">
                      <div className="m3-list__main">
                        <span className="m3-list__title">{row.text}</span>
                        <span className="md-typescale-body-small text-faint tabular">
                          避让 {row.skipCount} 次
                        </span>
                      </div>
                      <div className="m3-list__actions">
                        <Button
                          variant="text"
                          aria-label={`撤销避让 ${row.text}`}
                          onClick={() => onRemovePairFlag?.(row)}
                        >
                          撤销
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </Dialog>
      )}
    </>
  )
}
