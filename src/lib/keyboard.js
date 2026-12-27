/**
 * 软键盘避让。
 *
 * 安卓浏览器的软键盘不会改变布局视口（100vh 仍是全屏高度），所以全屏弹窗
 * dialog.m3-fsd 用 height: 100% 时，底部工具行与输入框会被键盘压住。
 * 这里把 visualViewport 的真实可见高度写进 CSS 变量，布局直接用变量定高，
 * 键盘弹出时弹窗整体收缩、内部列表让出空间，页脚与输入框自然落在键盘上方。
 */

const TEXT_INPUT_TYPES = new Set([
  'text', 'search', 'tel', 'url', 'email', 'password', 'number',
  'date', 'datetime-local', 'month', 'time', 'week',
])

const KEYBOARD_THRESHOLD = 80
let installed = false
let teardown = null
let revealTimer = 0
let lastInset = -1

/** Material Web 组件把真实 input 放在 shadow DOM 内，宿主也会拿到焦点 */
const isTextField = (el) => {
  if (!el || !el.tagName) return false
  const { tagName } = el
  if (tagName === 'TEXTAREA') return true
  if (tagName === 'INPUT') return TEXT_INPUT_TYPES.has((el.getAttribute('type') || 'text').toLowerCase())
  return tagName === 'MD-OUTLINED-TEXT-FIELD' || tagName === 'MD-FILLED-TEXT-FIELD'
}

const readInset = () => {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--kb-inset')
  const value = Number.parseFloat(raw)
  return Number.isFinite(value) ? value : 0
}

const scrollableAncestor = (el) => {
  let node = el.parentElement
  while (node && node !== document.body && node !== document.documentElement) {
    const style = getComputedStyle(node)
    if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) return node
    node = node.parentElement
  }
  return null
}

/** 输入框获得焦点后，把它（连同所在滚动容器）滚到键盘上沿之上 */
const revealFocused = () => {
  const active = document.activeElement
  if (!isTextField(active)) return
  const host = active.closest('md-outlined-text-field, md-filled-text-field') || active
  const box = host.getBoundingClientRect()
  const gap = 12
  const scroller = scrollableAncestor(host)
  if (scroller) {
    const frame = scroller.getBoundingClientRect()
    if (box.bottom > frame.bottom - gap) scroller.scrollTop += box.bottom - (frame.bottom - gap)
    else if (box.top < frame.top + gap) scroller.scrollTop -= frame.top + gap - box.top
    return
  }
  const inset = readInset()
  const limit = window.innerHeight - inset - gap
  if (inset > 0 && box.bottom > limit) window.scrollBy({ top: box.bottom - limit, behavior: 'smooth' })
}

const sync = () => {
  const viewport = window.visualViewport
  const layoutHeight = window.innerHeight
  // 可视高度不会大于布局视口；个别浏览器初始化阶段的值会偏大，取小值更安全
  const height = Math.round(Math.min(viewport ? viewport.height : layoutHeight, layoutHeight))
  const offset = Math.round(viewport ? viewport.offsetTop : 0)
  const inset = Math.max(0, layoutHeight - height - offset)
  const root = document.documentElement
  root.style.setProperty('--app-vvh', `${height}px`)
  root.style.setProperty('--app-vtop', `${offset}px`)
  root.style.setProperty('--kb-inset', `${inset}px`)
  root.toggleAttribute('data-kb-open', inset > KEYBOARD_THRESHOLD)
  if (inset === lastInset) return
  lastInset = inset
  clearTimeout(revealTimer)
  if (inset > KEYBOARD_THRESHOLD) revealTimer = setTimeout(revealFocused, 80)
}

const onFocusIn = (event) => {
  if (!isTextField(event.target)) return
  clearTimeout(revealTimer)
  // 键盘动画结束后再校正一次，避免用旧的可视高度计算滚动量
  revealTimer = setTimeout(revealFocused, 320)
}

export const installKeyboardAvoidance = () => {
  if (installed || typeof window === 'undefined') return teardown || (() => {})
  installed = true
  sync()
  const viewport = window.visualViewport
  viewport?.addEventListener('resize', sync)
  viewport?.addEventListener('scroll', sync)
  window.addEventListener('resize', sync)
  window.addEventListener('orientationchange', sync)
  document.addEventListener('focusin', onFocusIn)
  teardown = () => {
    viewport?.removeEventListener('resize', sync)
    viewport?.removeEventListener('scroll', sync)
    window.removeEventListener('resize', sync)
    window.removeEventListener('orientationchange', sync)
    document.removeEventListener('focusin', onFocusIn)
    clearTimeout(revealTimer)
    installed = false
  }
  return teardown
}

export default installKeyboardAvoidance
