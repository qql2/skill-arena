/**
 * 轻量触感反馈。
 * ---------------------------------------------------------------------------
 * 只用浏览器 Vibration API：Android Chrome / Samsung Internet 等可用，
 * iOS Safari 没有实现，桌面通常没有马达。不支持时静默跳过，不报错、不降级成声音。
 *
 * 时长按 MD3 的「短、轻、只在有意义的状态变化上」原则：10–15ms，
 * 且只在真实点击处理器里调用（Vibration API 需要用户激活）。
 */
const PATTERNS = Object.freeze({
  tab: 10, // 切 Tab：轻点一下
  navigate: 12, // 换一级页面
  confirm: 15, // 关键确认动作
})

export function hapticsSupported() {
  return typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function'
}

/** @returns {boolean} 是否真的调用了震动；不支持或失败一律 false */
export function hapticFeedback(kind = 'tab') {
  const pattern = PATTERNS[kind]
  if (pattern === undefined || !hapticsSupported()) return false
  try {
    return navigator.vibrate(pattern) !== false
  } catch {
    return false
  }
}
