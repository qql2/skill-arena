/**
 * 动作插画：把「技巧」映射到有限的「动作位」。
 * ---------------------------------------------------------------------------
 * 为什么不按技巧名配图：技巧是用户自己起的名字（「反手撕（快拨加转）」），
 * 无法穷举，新增一条就没图了。按标签组合推导则只需有限几张图，
 * 新技巧只要有标签就自动有图。
 *
 * 每个动作位都可以被用户自定义图片覆盖（localStorage 先存，后续可入库）。
 */

import { scenarioKeyOf } from '../db/normalize.js'
import {
  ACTIONS,
  AI_IMAGES,
  BANNER_IMAGES,
  BUILTIN_ART_DOMAIN,
  SCENE_IMAGES,
  resolveActionKey,
} from './presets.js'

/**
 * 内置动作位与图片清单不写在本文件，统一来自 presets.js。
 * 业务逻辑（封面存取、回退链、开关）与「预置了什么」解耦：
 * 预置为空时，本模块退化为「只有用户自定义封面」的纯通用实现。
 */
export { ACTIONS, AI_IMAGES, BANNER_IMAGES, BUILTIN_ART_DOMAIN, SCENE_IMAGES, resolveActionKey }

const CUSTOM_KEY = 'ttarena.illustrations.custom'

/** 用户自定义覆盖：{ [actionKey]: imageUrl } */
export function loadCustomIllustrations() {
  try {
    const raw = JSON.parse(localStorage.getItem(CUSTOM_KEY) || '{}')
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

export function saveCustomIllustration(actionKey, url) {
  const next = { ...loadCustomIllustrations() }
  const trimmed = String(url || '').trim()
  if (trimmed) next[actionKey] = trimmed
  else delete next[actionKey]
  try {
    localStorage.setItem(CUSTOM_KEY, JSON.stringify(next))
    return next
  } catch {
    return loadCustomIllustrations()
  }
}

/**
 * 插图功能开关。
 * 默认关闭：插图还在试水阶段，正式站不应在未确认时展示。
 * 打开方式：地址加 ?art=1，或在控制台 localStorage.setItem('ttarena.illustrations.on','1')。
 * 确认满意后把这里改成默认 true。
 */
export function illustrationEnabled() {
  try {
    if (new URLSearchParams(window.location.search).get('art') === '1') return true
    return localStorage.getItem('ttarena.illustrations.on') === '1'
  } catch {
    return false
  }
}

const COVERS_KEY = 'ttarena.scenario.covers'

/**
 * 取某个场景的封面。
 * 新数据按排序归一化后的场景键存；老数据可能按当时的点选顺序存过（未排序），
 * 所以先查规范键，再查原始顺序的键，最后按「排序后等价」扫一遍已有的键 ——
 * 这样换个点选顺序也找得到那张自定义封面。
 */
export function findScenarioCover(covers, tagIds) {
  const key = scenarioKeyOf(tagIds)
  if (covers?.[key]) return covers[key]
  if (covers?.[tagIds.join('+')]) return covers[tagIds.join('+')]
  for (const [k, url] of Object.entries(covers || {})) {
    if (url && scenarioKeyOf(String(k).split('+')) === key) return url
  }
  return null
}

/** 场景封面：{ [scenarioKey]: imageUrl }。通用场景下用户自己传图，所以与动作位分开存。 */
export function loadScenarioCovers() {
  try {
    const raw = JSON.parse(localStorage.getItem(COVERS_KEY) || '{}')
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

export function saveScenarioCover(scenarioKey, url) {
  const next = { ...loadScenarioCovers() }
  const trimmed = String(url || '').trim()
  if (trimmed) next[scenarioKey] = trimmed
  else delete next[scenarioKey]
  try {
    localStorage.setItem(COVERS_KEY, JSON.stringify(next))
    return next
  } catch {
    return loadScenarioCovers()
  }
}

/**
 * 场景视觉：给「这是哪个情境」一个图。
 * 回退链与场景 Banner 完全一致，两处共用一份，避免优先级各自漂移：
 *   自定义封面 → 场景图 → 动作位宽图 → 方图 → 无（调用方自己决定空态）
 *
 * 用户自定义封面不受域限制（自己传的图自己负责）；内置图只在 presets.js 声明了
 * 内置图库域（BUILTIN_ART_DOMAIN）时，才对那个域生效。
 *
 * @param {string[]} tagIds 场景标签（点选顺序无关）
 * @param {object}   covers loadScenarioCovers() 的结果
 * @param {string}   domainId 当前知识库 id
 * @returns {{ img: string|null, wide: boolean, source: string|null }}
 */
export function resolveScenarioArtwork(
  tagIds,
  covers = loadScenarioCovers(),
  domainId = null,
) {
  const key = scenarioKeyOf(tagIds)
  const actionKey = resolveActionKey({ expected_tags: tagIds })
  const cover = findScenarioCover(covers, tagIds)
  const builtin = BUILTIN_ART_DOMAIN != null && domainId === BUILTIN_ART_DOMAIN
  const scene = builtin ? SCENE_IMAGES[key] || null : null
  const banner = builtin ? BANNER_IMAGES[actionKey] || null : null
  const square = builtin ? AI_IMAGES[actionKey] || null : null
  const img = cover || scene || banner || square || null
  const source = cover ? 'cover' : scene ? 'scene' : banner ? 'banner' : square ? 'square' : null
  return {
    img,
    // 只有内置宽图才按 32% 裁切位；自定义封面和方图当普通图
    wide: source === 'scene' || source === 'banner',
    source,
  }
}
