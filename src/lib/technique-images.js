/**
 * 技巧配图的本机副本（localStorage）
 * ---------------------------------------------------------------------------
 * 现在配图的真身是云端：数据库模式下网页选图直接上传到对象存储，写进
 * techniques.image_url（和 AI 的 saa image-upload 同一个桶、同一列）。
 *
 * 本机这份只是「还没上云的草稿」：本地模式没有服务器时用它；数据库模式下
 * 老数据（本机上存的图）先当显示兜底，下次保存时补传上云后就不再需要。
 *
 * 显示口径：云端优先，本机图兜底（见 resolveTechniqueImage）。
 * 用 useSyncExternalStore 让列表 / 详情 / 对战卡在存图后立刻刷新，
 * 不必等页面重挂载。
 */

import { useSyncExternalStore } from 'react'

const IMAGES_KEY = 'ttarena.technique.images'

let cache = null
const listeners = new Set()

function read() {
  try {
    const raw = JSON.parse(localStorage.getItem(IMAGES_KEY) || '{}')
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

function snapshot() {
  if (!cache) cache = read()
  return cache
}

function emit() {
  for (const fn of listeners) fn()
}

function subscribe(fn) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** 当前全部技巧配图：{ [techniqueId]: imageUrl } */
export function loadTechniqueImages() {
  return snapshot()
}

/**
 * 写入 / 移除一张技巧配图。url 为空即删除。
 * 返回写入后的完整映射；配额满时原样返回旧映射，调用方比对 key 判断是否真的存上。
 */
export function saveTechniqueImage(key, url) {
  const next = { ...snapshot() }
  const trimmed = String(url || '').trim()
  if (trimmed) next[key] = trimmed
  else delete next[key]
  try {
    localStorage.setItem(IMAGES_KEY, JSON.stringify(next))
    cache = next
  } catch {
    cache = read()
  }
  emit()
  return cache
}

/** 新建技巧：把暂存图搬到正式 id 下（成功后清掉暂存键） */
export function promoteTechniqueImage(draftKey, id) {
  const imgs = snapshot()
  const url = imgs[draftKey]
  if (!draftKey || !id || !url) return
  saveTechniqueImage(id, url)
  saveTechniqueImage(draftKey, '')
}

/** React 侧订阅：存图 / 删图后自动重渲染 */
export function useTechniqueImages() {
  return useSyncExternalStore(subscribe, snapshot, () => ({}))
}

/**
 * 一条技巧该显示哪张图：云端优先，本机图兜底。
 * 云端那张是 AI 和网页共用的同一张（techniques.image_url），
 * 本机图只在「还没上云」时顶上（本地模式，或老数据首次补传前）。
 */
export function resolveTechniqueImage(technique, localImages) {
  return technique?.image_url || localImages?.[technique?.id] || ''
}
