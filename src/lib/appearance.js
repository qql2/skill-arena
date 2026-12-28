import { M3_SCHEMES } from './m3schemes.js'

/**
 * 外观（Material You 动态配色）。
 *
 * Web 端读不到 Android 系统的动态取色（那是系统级 API，浏览器没有暴露），
 * 所以这里落地的是 Material 3 的标准做法：给定一个来源色（seed），用 HCT
 * 色调阶推出整套 MD3 色彩角色。色板取自 Android/Material You 常用的壁纸来源色。
 */

export const APPEARANCE_KEY = 'saa.appearance.v1'
const STYLE_ID = 'saa-m3-scheme'
const ANIM_CLASS = 'saa-color-anim'

/** Android / Material You 常用来源色，顺序即设置面板顺序 */
export const PALETTES = [
  { id: 'orange', name: '橘橙', hex: '#F97316', hint: '站点原有品牌色' },
  { id: 'purple', name: '紫罗兰', hex: '#6750A4', hint: 'Material 3 基准色' },
  { id: 'blue', name: '晴空蓝', hex: '#4285F4', hint: 'Android 默认蓝' },
  { id: 'green', name: '青柠绿', hex: '#34A853', hint: 'Android 默认绿' },
  { id: 'teal', name: '青碧', hex: '#00A3A3', hint: '清凉向' },
  { id: 'pink', name: '樱粉', hex: '#F06292', hint: '柔和向' },
  { id: 'red', name: '朱砂红', hex: '#EA4335', hint: '高强调' },
  { id: 'yellow', name: '琥珀黄', hex: '#F9AB00', hint: '暖调' },
]

export const MODES = [
  { id: 'system', name: '跟随系统', icon: 'sync' },
  { id: 'light', name: '浅色', icon: 'premium' },
  { id: 'dark', name: '深色', icon: 'block' },
]

const DEFAULT_APPEARANCE = { palette: 'orange', mode: 'system' }

export function readAppearance() {
  try {
    const raw = JSON.parse(window.localStorage.getItem(APPEARANCE_KEY) || 'null')
    if (raw && M3_SCHEMES[raw.palette]) {
      const mode = raw.mode === 'light' || raw.mode === 'dark' ? raw.mode : 'system'
      return { palette: raw.palette, mode }
    }
  } catch {
    /* 隐私模式或损坏数据：回落到默认色板 */
  }
  return { ...DEFAULT_APPEARANCE }
}

function varsBlock(vars) {
  return Object.entries(vars)
    .map(([name, value]) => `--md-sys-color-${name}:${value};`)
    .join('')
}

export function buildSchemeCss(paletteId) {
  const scheme = M3_SCHEMES[paletteId] || M3_SCHEMES.orange
  // 与 tokens.css 的选择器结构一一对应，注入在文档尾部时按同优先级覆盖
  return [
    `:root{${varsBlock(scheme.light)}}`,
    `@media (prefers-color-scheme: dark){:root:not([data-theme='light']){${varsBlock(scheme.dark)}}}`,
    `:root[data-theme='dark']{${varsBlock(scheme.dark)}}`,
  ].join('')
}

function systemPrefersDark() {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  )
}

export function isDarkNow(mode) {
  if (mode === 'dark') return true
  if (mode === 'light') return false
  return systemPrefersDark()
}

/** 让 Android Chrome 的地址栏/状态栏跟着站点底色走（meta theme-color） */
function syncMetaThemeColor(paletteId, mode) {
  const scheme = M3_SCHEMES[paletteId] || M3_SCHEMES.orange
  const dark = isDarkNow(mode)
  const color = dark ? scheme.dark.surface : scheme.light.surface
  let meta = document.querySelector('meta[name="theme-color"]')
  if (!meta) {
    meta = document.createElement('meta')
    meta.setAttribute('name', 'theme-color')
    document.head.appendChild(meta)
  }
  meta.setAttribute('content', color)
}

/**
 * 应用外观。
 * @param {{palette?: string, mode?: 'system'|'light'|'dark'}} next
 * @param {{persist?: boolean, animate?: boolean}} opts
 */
export function applyAppearance(next = {}, opts = {}) {
  const { persist = true, animate = false } = opts
  const current = readAppearance()
  const palette = M3_SCHEMES[next.palette] ? next.palette : current.palette
  const mode = ['system', 'light', 'dark'].includes(next.mode) ? next.mode : current.mode

  const root = document.documentElement

  let style = document.getElementById(STYLE_ID)
  if (!style) {
    style = document.createElement('style')
    style.id = STYLE_ID
    // 注入到 head 末尾，晚于 tokens.css 的同名变量
    document.head.appendChild(style)
  }
  style.textContent = buildSchemeCss(palette)

  if (mode === 'system') root.removeAttribute('data-theme')
  else root.setAttribute('data-theme', mode)
  root.style.colorScheme = mode === 'system' ? 'light dark' : mode

  if (animate) {
    // 换色时给一次性颜色过渡，避免整页硬切；初次加载不加，防止首屏闪一下
    root.classList.add(ANIM_CLASS)
    window.setTimeout(() => root.classList.remove(ANIM_CLASS), 900)
  }

  syncMetaThemeColor(palette, mode)

  if (persist) {
    try {
      window.localStorage.setItem(APPEARANCE_KEY, JSON.stringify({ palette, mode }))
    } catch {
      /* 存不下就算了，当前会话仍然生效 */
    }
  }

  return { palette, mode }
}

/** 系统亮暗变化时同步 meta 颜色（跟随系统模式下） */
export function watchSystemTheme() {
  if (!window.matchMedia) return () => {}
  const mq = window.matchMedia('(prefers-color-scheme: dark)')
  const onChange = () => {
    const { palette, mode } = readAppearance()
    if (mode === 'system') syncMetaThemeColor(palette, mode)
  }
  mq.addEventListener?.('change', onChange)
  return () => mq.removeEventListener?.('change', onChange)
}
