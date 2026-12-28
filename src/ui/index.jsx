/**
 * MD3 组件层 —— 全部基于 @material/web 或 MD3 token
 * 业务代码只从这里取组件，不直接使用 md-* 元素
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from './icons.jsx'
import { hapticFeedback } from '../lib/haptics.js'

import '@material/web/button/filled-button.js'
import '@material/web/button/filled-tonal-button.js'
import '@material/web/button/outlined-button.js'
import '@material/web/button/text-button.js'
import '@material/web/button/elevated-button.js'
import '@material/web/iconbutton/icon-button.js'
import '@material/web/fab/fab.js'
import '@material/web/textfield/outlined-text-field.js'
import '@material/web/dialog/dialog.js'
import '@material/web/chips/filter-chip.js'
import '@material/web/chips/assist-chip.js'
import '@material/web/list/list.js'
import '@material/web/list/list-item.js'
import '@material/web/progress/linear-progress.js'
import '@material/web/progress/circular-progress.js'
import '@material/web/divider/divider.js'
import '@material/web/select/outlined-select.js'
import '@material/web/select/select-option.js'
import '@material/web/tabs/tabs.js'
import '@material/web/tabs/primary-tab.js'
import '@material/web/checkbox/checkbox.js'
import '@material/web/menu/menu.js'
import '@material/web/menu/menu-item.js'

/* ------------------------------------------------------------------ 按钮 */

const BUTTON_TAGS = {
  filled: 'md-filled-button',
  tonal: 'md-filled-tonal-button',
  elevated: 'md-elevated-button',
  outlined: 'md-outlined-button',
  text: 'md-text-button',
}

export function Button({
  variant = 'filled',
  icon,
  danger,
  loading = false,
  className = '',
  children,
  disabled,
  ...rest
}) {
  const Tag = BUTTON_TAGS[variant] || BUTTON_TAGS.filled
  return (
    <Tag
      className={`${danger ? 'm3-btn-danger' : ''} ${className}`.trim() || undefined}
      disabled={disabled || loading || undefined}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading && (
        <md-circular-progress
          indeterminate
          style={{ width: 18, height: 18, marginInlineEnd: 8, flex: '0 0 auto' }}
        />
      )}
      {!loading && icon && <Icon slot="icon" name={icon} size={18} />}
      {children}
    </Tag>
  )
}

/** MD3 checkbox：容器 48dp 触摸目标，label 走 body-large */
export function Checkbox({ checked, onCheckedChange, label, ...rest }) {
  const ref = useRef(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return undefined
    const handler = () => onCheckedChange?.(el.checked)
    el.addEventListener('change', handler)
    return () => el.removeEventListener('change', handler)
  }, [onCheckedChange])

  useEffect(() => {
    const el = ref.current
    if (el && el.checked !== Boolean(checked)) el.checked = Boolean(checked)
  }, [checked])

  return (
    <label className="m3-check">
      <md-checkbox ref={ref} checked={checked || undefined} {...rest} />
      {label && <span className="md-typescale-body-medium">{label}</span>}
    </label>
  )
}

/**
 * MD3 menu 按钮：文字按钮 + 锚定菜单。
 * 外层 .m3-menu-anchor 只用来收拢触发按钮，菜单本身用 fixed 视口定位。
 */
export function MenuButton({ label, items, onSelect, icon = 'expand_more', iconOnly = false, disabled, ariaLabel }) {
  const btnRef = useRef(null)
  const menuRef = useRef(null)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    if (menuRef.current && btnRef.current) menuRef.current.anchorElement = btnRef.current
  }, [])

  // MD3/ARIA：菜单按钮需要暴露展开状态，读屏才知道菜单是否打开
  useEffect(() => {
    const el = menuRef.current
    if (!el) return undefined
    const onOpened = () => setExpanded(true)
    const onClosed = () => setExpanded(false)
    el.addEventListener('opened', onOpened)
    el.addEventListener('closed', onClosed)
    return () => {
      el.removeEventListener('opened', onOpened)
      el.removeEventListener('closed', onClosed)
    }
  }, [])

  /* 展开期间页面一滚动就收起。
     -------------------------------------------------------------------------
     菜单用 fixed（视口坐标）锚在触发按钮下方，页面滚动后按钮位置会移开，
     菜单留在原处就会和按钮脱节，移动端习惯是直接收起。
     刚打开的一小段时间不响应，避免打开动画/首项聚焦引起的滚动把菜单立刻关掉。 */
  useEffect(() => {
    if (!expanded) return undefined
    const menu = menuRef.current
    if (!menu) return undefined
    const openedAt = performance.now()
    const close = () => {
      if (performance.now() - openedAt < 200) return
      menu.close()
    }
    window.addEventListener('scroll', close, { passive: true, capture: true })
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('scroll', close, { capture: true })
      window.removeEventListener('resize', close)
    }
  }, [expanded])

  return (
    <span className="m3-menu-anchor">
      <button
        ref={btnRef}
        type="button"
        className={`m3-menu-trigger${iconOnly ? ' m3-menu-trigger--icon' : ''}`}
        disabled={disabled || undefined}
        aria-label={ariaLabel || label}
        aria-haspopup="menu"
        aria-expanded={expanded}
        onClick={() => {
          const menu = menuRef.current
          if (!menu) return
          // 再点一次触发按钮应收起菜单（MD3 菜单锚点的常规行为）
          if (menu.open) menu.close()
          else menu.show()
        }}
      >
        {iconOnly ? (
          <Icon name={icon} size={24} />
        ) : (
          <>
            <span className="m3-menu-trigger__label">{label}</span>
            <Icon name={icon} size={18} />
          </>
        )}
      </button>
      {/* fixed：按视口坐标锚定触发按钮。若用 popover，页面滚过一段后 surface 会按
          文档坐标落位，菜单跑到屏幕中间而不是按钮下方。 */}
      <md-menu ref={menuRef} quick positioning="fixed" aria-label={ariaLabel || label}>
        {items.map((it) => [
          it.divider ? <md-divider key={`${it.id}--divider`} /> : null,
          <md-menu-item
            key={it.id}
            selected={it.selected || undefined}
            className={it.danger ? 'm3-menu-item--danger' : undefined}
            onClick={() => {
              menuRef.current?.close()
              onSelect?.(it.id)
            }}
          >
            {it.icon && <Icon slot="start" name={it.icon} size={20} />}
            <div slot="headline">{it.label}</div>
            {it.supportingText && <div slot="supporting-text">{it.supportingText}</div>}
          </md-menu-item>,
        ])}
      </md-menu>
    </span>
  )
}

export function IconButton({ icon, label, size = 24, loading = false, disabled, ...rest }) {
  return (
    <md-icon-button
      {...rest}
      aria-label={label}
      title={label}
      disabled={disabled || loading || undefined}
      aria-busy={loading || undefined}
    >
      {loading ? (
        <md-circular-progress indeterminate style={{ width: 20, height: 20 }} />
      ) : (
        <Icon name={icon} size={size} />
      )}
    </md-icon-button>
  )
}

export function Fab({ icon, label, variant = 'primary', size = 'medium', ...rest }) {
  return (
    <md-fab {...rest} variant={variant} size={size} aria-label={label} label={label}>
      <Icon slot="icon" name={icon} size={24} />
    </md-fab>
  )
}

/* ------------------------------------------------------------------ Tabs */

export function Tabs({ value, items, onChange }) {
  return (
    <md-tabs className="m3-tabs">
      {items.map((it) => (
        <md-primary-tab
          key={it.id}
          active={value === it.id || undefined}
          onClick={() => {
            if (it.id !== value) hapticFeedback('tab')
            onChange(it.id)
          }}
        >
          {it.label}
        </md-primary-tab>
      ))}
    </md-tabs>
  )
}

/* ------------------------------------------------------------------ 分段按钮 */

/**
 * variant="filled"：MD3 Expressive 的实心分段按钮 —— 外层一个圆角容器，
 * 选中段是容器内的实心胶囊。用于吸顶栏里需要视觉分量的视图切换。
 * 默认（不传 variant）保持描边形态，用于嵌在行文里的小控件。
 *
 * showCheck：单选的纯文字分段按钮传 false。规范里单选的勾选标记是可选的，
 * 靠选中段的容器色就能读出来；留着勾还会让选中段比未选中段宽 18px，
 * 每次切换整个控件宽度跳动（2026-12-11 对战页排序就是这个问题）。
 */
export function SegmentedButton({ value, options, onChange, variant = '', showCheck = true }) {
  return (
    <div
      className={`m3-segmented${variant ? ` m3-segmented--${variant}` : ''}`}
      role="group"
    >
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          className="m3-segmented__item"
          aria-pressed={value === opt.id}
          onClick={() => {
            if (opt.id !== value) hapticFeedback('tab')
            onChange(opt.id)
          }}
          title={opt.hint || ''}
        >
          {/*
            选项自带 icon 时用该图标（并列视图的语义图标，如记分板/柱状图）：
            图标位常驻 18px，切换时选中段宽度不变，整个控件不会左右抖动。
            没给 icon 的用法保留原来的 check 标记行为（可用 showCheck=false 关掉）。
          */}
          {opt.icon ? (
            <Icon name={opt.icon} size={18} />
          ) : (
            showCheck && value === opt.id && <Icon name="check" size={18} />
          )}
          {opt.label}
        </button>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ 卡片 */

export function Card({ variant = 'elevated', children, className = '', ...rest }) {
  return (
    <div className={`m3-card m3-card--${variant} ${className}`.trim()} {...rest}>
      {children}
    </div>
  )
}

export function CardHeader({ title, subtitle, action }) {
  return (
    <div className="m3-card__header">
      <div style={{ minWidth: 0 }}>
        <div className="m3-card__title">{title}</div>
        {subtitle && <div className="m3-card__subtitle">{subtitle}</div>}
      </div>
      {action && <div className="spacer">{action}</div>}
    </div>
  )
}

/* ------------------------------------------------------------------ 输入 */

export function TextField({ value, onValueChange, label, ...rest }) {
  const ref = useRef(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const next = value == null ? '' : String(value)
    if (el.value !== next) el.value = next
  }, [value])

  return (
    <md-outlined-text-field
      ref={ref}
      label={label}
      {...rest}
      onInput={(e) => onValueChange?.(e.target.value)}
    />
  )
}

export function TextArea({ value, onValueChange, label, rows = 3, ...rest }) {
  const ref = useRef(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const next = value == null ? '' : String(value)
    if (el.value !== next) el.value = next
  }, [value])

  return (
    <md-outlined-text-field
      ref={ref}
      type="textarea"
      rows={rows}
      label={label}
      {...rest}
      onInput={(e) => onValueChange?.(e.target.value)}
    />
  )
}

/**
 * 自适应高度文本域：内容多长就多高（1–maxRows 行），超过上限内部滚动。
 *
 * 为什么不用 TextArea + rows：rows 是固定值 —— 长标题要么被截成一行看不全，
 * 要么预留 3 行留一大片空白。@material/web 的文本域没有 auto-grow，
 * 内部 textarea 在自己 shadow DOM 里，所以这里按 scrollHeight 直接量。
 * 行高上限用 computed line-height 算，字体加载后重量一次，避免首帧量到回退字体。
 */
export function AutoGrowTextArea({
  value,
  onValueChange,
  label,
  minRows = 1,
  maxRows = 6,
  ...rest
}) {
  const ref = useRef(null)

  /**
   * 量一次并设高。返回 false = 还没布局（scrollHeight 为 0，弹窗动画中常见），
   * 调用方应下一帧再试。最小高度始终按 minRows 行给，绝不让输入框塌成 0 高。
   */
  const fit = useCallback(() => {
    const ta = ref.current?.shadowRoot?.querySelector('textarea')
    if (!ta) return false
    const cs = getComputedStyle(ta)
    const line = parseFloat(cs.lineHeight) || 24
    const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
    const min = line * minRows + pad
    const max = line * maxRows + pad
    ta.style.resize = 'none'
    ta.style.height = 'auto'
    const content = ta.scrollHeight
    ta.style.height = `${Math.max(min, Math.min(content || min, max))}px`
    ta.style.overflowY = content > max ? 'auto' : 'hidden'
    return content > 0
  }, [minRows, maxRows])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const next = value == null ? '' : String(value)
    if (el.value !== next) el.value = next
    fit()
  }, [value, fit])

  useEffect(() => {
    fit()
    // 弹窗刚打开时元素还没布局（scrollHeight=0）：连着几帧重量，最多 10 帧。
    // 字体换上来后 line-height 也会变，ready 后再补一次。
    let raf = 0
    let tries = 0
    const tick = () => {
      if (!fit() && ++tries < 10) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    let dead = false
    document.fonts?.ready?.then(() => {
      if (!dead) fit()
    })
    const onResize = () => fit()
    window.addEventListener('resize', onResize)
    return () => {
      dead = true
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', onResize)
    }
  }, [fit])

  return (
    <md-outlined-text-field
      ref={ref}
      type="textarea"
      rows={minRows}
      label={label}
      {...rest}
      onInput={(e) => {
        fit()
        onValueChange?.(e.target.value)
      }}
    />
  )
}

export function Select({ value, onValueChange, label, options, ...rest }) {
  const ref = useRef(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (el.value !== value) el.value = value
  }, [value])

  return (
    <md-outlined-select
      ref={ref}
      label={label}
      {...rest}
      onChange={(e) => onValueChange?.(e.target.value)}
    >
      {options.map((opt) => (
        <md-select-option key={opt.value} value={opt.value}>
          <div slot="headline">{opt.label}</div>
        </md-select-option>
      ))}
    </md-outlined-select>
  )
}

/* ------------------------------------------------------------------ 芯片 */

export function FilterChip({ label, selected, onClick, ...rest }) {
  return <md-filter-chip {...rest} label={label} selected={selected || undefined} onClick={onClick} />
}

export function AssistChip({ label, onClick, ...rest }) {
  return <md-assist-chip {...rest} label={label} onClick={onClick} />
}

/* ------------------------------------------------------------------ 进度 */

export function LinearProgress({ value, label }) {
  return (
    <md-linear-progress
      value={value}
      aria-label={label || '进度'}
      style={{ width: '100%' }}
    />
  )
}

export function CircularProgress({ label = '读取中' }) {
  return (
    <div className="row" role="status" aria-live="polite">
      <md-circular-progress indeterminate style={{ width: 20, height: 20 }} />
      <span className="md-typescale-body-medium text-muted">{label}…</span>
    </div>
  )
}

export function Loading({ label = '读取中' }) {
  return <CircularProgress label={label} />
}

export function Divider() {
  return <md-divider />
}

/* ------------------------------------------------------------------ 对话框 */

/**
 * 弹窗打开时锁住背景滚动。
 * ---------------------------------------------------------------------------
 * 原生 <dialog>.showModal() 只让背景 inert，**不阻止滚动链**：
 * 弹窗内容滚到尽头后继续滚，滚动会落到 document 上，背景页面跟着动。
 * 用引用计数处理嵌套弹窗；脏位置记下来，关闭时还原（否则页面会跳回顶部）。
 */
let scrollLockCount = 0
let scrollLockSaved = null

function lockBodyScroll() {
  if (scrollLockCount === 0) {
    scrollLockSaved = {
      y: window.scrollY,
      overflow: document.body.style.overflow,
      position: document.body.style.position,
      top: document.body.style.top,
      width: document.body.style.width,
    }
    // position: fixed 是 iOS 上唯一可靠的锁法，overflow: hidden 单独用会被回弹滚动绕过
    document.body.style.overflow = 'hidden'
    document.body.style.position = 'fixed'
    document.body.style.top = `-${scrollLockSaved.y}px`
    document.body.style.width = '100%'
  }
  scrollLockCount += 1
}

function unlockBodyScroll() {
  scrollLockCount = Math.max(0, scrollLockCount - 1)
  if (scrollLockCount === 0 && scrollLockSaved) {
    document.body.style.overflow = scrollLockSaved.overflow
    document.body.style.position = scrollLockSaved.position
    document.body.style.top = scrollLockSaved.top
    document.body.style.width = scrollLockSaved.width
    window.scrollTo(0, scrollLockSaved.y)
    scrollLockSaved = null
  }
}

function useScrollLock(locked) {
  useEffect(() => {
    if (!locked || typeof window === 'undefined') return undefined
    lockBodyScroll()
    return unlockBodyScroll
  }, [locked])
}

/**
 * 让系统返回手势 / 返回键先关弹窗，而不是直接回上一页。
 * ---------------------------------------------------------------------------
 * 原生 <dialog> 不碰浏览器历史，安卓全屏手势走 history.back()，会把整个页面退掉。
 * 打开时压一条带 marker 的记录，返回时 popstate 命中 → 关弹窗。
 *
 * 三个必须处理的坑：
 * 1) onClose 多为内联箭头函数，直接进依赖会让 effect 每次渲染重跑 → 用 ref 存最新值；
 * 2) StrictMode 会 mount→cleanup→mount，cleanup 里绝不能调 history.back()（会把第二次挂载
 *    的监听误判成用户返回，弹窗刚开就被关）。回收历史只在「内部主动关闭」时做；
 * 3) 嵌套弹窗关内层时也会触发外层的 popstate → 用 event.state 判断记录归属。
 */
function useBackToClose(open, onClose) {
  const closeRef = useRef(onClose)
  const markerRef = useRef(null)
  const suppressRef = useRef(false)

  useEffect(() => {
    closeRef.current = onClose
  })

  /** 内部发起的关闭（X / 取消 / 遮罩 / ESC）：先回收压入的记录，再通知上层卸载 */
  const requestClose = useCallback(() => {
    const marker = markerRef.current
    if (marker && window.history.state?.m3Dialog === marker) {
      suppressRef.current = true
      markerRef.current = null
      window.history.back()
    }
    closeRef.current?.()
  }, [])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined

    // StrictMode 的二次挂载复用同一条记录，避免压两条
    let marker = markerRef.current
    if (!marker || window.history.state?.m3Dialog !== marker) {
      marker = `m3dlg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
      markerRef.current = marker
      const prev = window.history.state
      window.history.pushState({ ...(prev && typeof prev === 'object' ? prev : {}), m3Dialog: marker }, '')
    }

    const onPop = (e) => {
      if (suppressRef.current) {
        suppressRef.current = false
        return
      }
      // 弹回仍是我自己的记录 = 内层弹窗退出，不该关我
      if (e.state && e.state.m3Dialog === marker) return
      markerRef.current = null
      closeRef.current?.()
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [open])

  return requestClose
}

/** 窗口是否处于 MD3 的 compact 断点（<600dp）。全屏对话框只在这个区间启用。 */
export function useCompact(query = '(max-width: 600px)') {
  const [compact, setCompact] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(query).matches,
  )
  useEffect(() => {
    const mq = window.matchMedia(query)
    const onChange = (e) => setCompact(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [query])
  return compact
}

/**
 * MD3 full-screen dialog（仅 compact 窗口）。
 * 原生 <dialog>.showModal() 自带焦点陷阱 / 背景 inert / ESC 关闭，
 * 顶栏按规范排：左 close、中标题、右主操作文字按钮。
 */
function FullScreenDialog({ onClose, headline, children, primaryAction }) {
  const ref = useRef(null)
  const requestClose = useBackToClose(true, onClose)
  useScrollLock(true)

  useEffect(() => {
    const el = ref.current
    if (el && !el.open) el.showModal()
  }, [])

  useEffect(() => {
    const el = ref.current
    if (!el) return undefined
    // ESC 交给上层卸载，避免原生关闭后 React 树里还挂着
    const onCancel = (e) => {
      e.preventDefault()
      requestClose()
    }
    el.addEventListener('cancel', onCancel)
    return () => el.removeEventListener('cancel', onCancel)
  }, [requestClose])

  return (
    <dialog ref={ref} className="m3-fsd" aria-label={typeof headline === 'string' ? headline : '对话框'}>
      <header className="m3-fsd__bar">
        <button type="button" className="m3-fsd__close" aria-label="关闭" onClick={requestClose}>
          <Icon name="close" size={24} />
        </button>
        <h2 className="m3-fsd__title">{headline}</h2>
        {primaryAction ? (
          <div className="m3-fsd__primary">{primaryAction}</div>
        ) : (
          <span className="m3-fsd__spacer" aria-hidden="true" />
        )}
      </header>
      <div className="m3-fsd__content">{children}</div>
    </dialog>
  )
}

/**
 * Basic dialog（卡片 + 遮罩 + 底部动作）。
 * 单独成组件，保证一次只注册一条返回历史记录 —— 否则全屏分支会把记录压两份。
 */
function BasicDialog({ open, onClose, headline, children, actions, showClose = true }) {
  const ref = useRef(null)
  const requestClose = useBackToClose(open, onClose)
  useScrollLock(open)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (open && !el.open) el.show()
    else if (!open && el.open) el.close()
  }, [open])

  useEffect(() => {
    const el = ref.current
    if (!el) return undefined
    const handler = () => requestClose()
    el.addEventListener('closed', handler)
    return () => el.removeEventListener('closed', handler)
  }, [requestClose])

  return (
    <md-dialog ref={ref}>
      {headline && (
        <div slot="headline" className="m3-dialog__head">
          <span className="m3-dialog__title">{headline}</span>
          {showClose && onClose && (
            <md-icon-button className="m3-dialog__close" aria-label="关闭" onClick={requestClose}>
              <Icon name="close" size={24} />
            </md-icon-button>
          )}
        </div>
      )}
      <div slot="content">{children}</div>
      {actions && <div slot="actions">{actions}</div>}
    </md-dialog>
  )
}

/**
 * 对话框。两种形态，按 MD3 规范切换：
 * - 桌面 / 短内容：basic dialog（卡片 + 遮罩 + 底部动作）
 * - compact 窗口 + 长内容（传 fullscreen）：full-screen dialog
 */
export function Dialog({
  open,
  onClose,
  headline,
  children,
  actions,
  fullscreen,
  showClose = true,
  primaryAction,
}) {
  const compact = useCompact()

  if (compact && fullscreen) {
    return (
      <FullScreenDialog onClose={onClose} headline={headline} primaryAction={primaryAction}>
        {children}
      </FullScreenDialog>
    )
  }

  return (
    <BasicDialog
      open={open}
      onClose={onClose}
      headline={headline}
      actions={actions}
      showClose={showClose}
    >
      {children}
    </BasicDialog>
  )
}

/* ------------------------------------------------------------------ Snackbar */

/**
 * MD3 规范：同一时刻只显示一条，自动消失由 store 的计时器控制（4s / 出错 10s）
 */
export function SnackbarHost({ toasts }) {
  const current = toasts?.[toasts.length - 1]
  if (!current) return null

  return (
    <div className="m3-snackbar-host" aria-live="polite" aria-atomic="true">
      <div className="m3-snackbar" role="status">
        <span className="m3-snackbar__text">{current.message}</span>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ 确认框 */

/**
 * MD3 确认对话框：替代 window.confirm / window.alert。
 * 用法：const [confirm, confirmDialog] = useConfirm()；await confirm({...})
 */
export function useConfirm() {
  const [req, setReq] = useState(null)

  const confirm = (opts) =>
    new Promise((resolve) => {
      setReq({
        mode: 'confirm',
        confirmLabel: '确定',
        cancelLabel: '取消',
        ...opts,
        resolve,
      })
    })

  const alert = (opts) =>
    new Promise((resolve) => {
      setReq({
        mode: 'alert',
        confirmLabel: '知道了',
        ...opts,
        resolve,
      })
    })

  const settle = (value) => {
    req?.resolve(value)
    setReq(null)
  }

  const dialog = req ? (
    <Dialog
      open
      headline={req.title}
      onClose={() => settle(false)}
      showClose={false}
      actions={
        <>
          {req.mode !== 'alert' && (
            <Button variant="text" onClick={() => settle(false)}>
              {req.cancelLabel}
            </Button>
          )}
          <Button variant="text" danger={req.danger} onClick={() => settle(true)}>
            {req.confirmLabel}
          </Button>
        </>
      }
    >
      <div className="md-typescale-body-medium">{req.message}</div>
    </Dialog>
  ) : null

  return [confirm, dialog, alert]
}

/* ------------------------------------------------------------------ 空态 */

export function Empty({ title, children }) {
  return (
    <div className="stack-tight" style={{ padding: '32px 16px', textAlign: 'center' }}>
      <div className="md-typescale-title-medium text-muted">{title}</div>
      {children && <div className="md-typescale-body-medium text-faint">{children}</div>}
    </div>
  )
}

export { Icon }
