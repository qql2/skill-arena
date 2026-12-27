/**
 * 轻量埋点（2026-12-26；2026-12-27 增加服务端付费成功事件 paid）
 * ---------------------------------------------------------------------------
 * 只往 Supabase `analytics_events` 表追加一行（匿名 INSERT，读走 service_role）。
 * 不装任何第三方统计脚本；本地模式（没有数据库）直接 no-op。
 *
 * 事件清单（与 db/migrations/0021_analytics.sql / 0022_paid_analytics.sql 对齐）：
 *   前端 track() 上报（CLIENT_EVENTS）：
 *     page_view · signup · login · domain_create · technique_create · battle_create
 *   仅服务端写入（SERVER_ONLY_EVENTS，前端 track() 会直接忽略）：
 *     paid —— 支付确认成功时由 Pages Functions 以 service_role 写入：
 *       爱发电 /api/afdian/webhook（留言邮箱自动开通）或 /api/afdian/claim（订单号兑换成功），
 *       支付宝即刻收 /api/vibepay/status（purchase.consult 返回 ALLOW 且权益确有变化）。
 *       下单 / 兑换请求会带上 readAttribution() 的 visitor_id(sa_vid) 与首次 UTM(sa_utm)，
 *       由服务端在核单成功时回填到 paid 行（meta 记 channel / order_id / plan 等）。
 *
 * 约定：
 *   · 事件名小写 + 下划线，2~40 字符（与 0021_analytics.sql 的 check 一致）
 *   · visitor_id 存在 localStorage `sa_vid`，是随机 UUID，不关联身份
 *   · UTM 首次触达写 localStorage `sa_utm`，30 天内所有事件都带上
 *   · 上报一律 fire-and-forget：失败不重试、不弹错、不阻塞界面
 */

import { config } from '../db/config.js'

export const VISITOR_KEY = 'sa_vid'
export const UTM_KEY = 'sa_utm'
export const UTM_TTL = 30 * 24 * 60 * 60 * 1000

export const UTM_FIELDS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']

/** 前端可上报的事件（track() 白名单说明用；校验仍是通用正则） */
export const CLIENT_EVENTS = [
  'page_view',
  'signup',
  'login',
  'domain_create',
  'technique_create',
  'battle_create',
]
/** 只允许服务端核单成功后写入的事件：前端不得上报（防重复计数 / 防伪造付费成功） */
export const SERVER_ONLY_EVENTS = ['paid']
/** 全部事件清单（漏斗：page_view → signup/login → domain/technique/battle_create → paid） */
export const EVENTS = [...CLIENT_EVENTS, ...SERVER_ONLY_EVENTS]

const EVENT_RE = /^[a-z][a-z0-9_]{1,39}$/
const VISITOR_RE = /^[A-Za-z0-9_-]{8,64}$/

function storageGet(key) {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function storageSet(key, value) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* 隐私模式 / 存储被禁：忽略，埋点不能影响主流程 */
  }
}

/** 从 `?utm_source=...` 这类查询串里取 UTM（只保留白名单字段，各截 80 字符） */
export function utmFromSearch(search) {
  const out = {}
  let params
  try {
    params = new URLSearchParams(search || '')
  } catch {
    return out
  }
  for (const field of UTM_FIELDS) {
    const raw = params.get(field)
    if (raw) out[field] = String(raw).trim().slice(0, 80)
  }
  return out
}

/** 把一次事件拼成 `analytics_events` 的一行；非法事件名 / visitor_id 返回 null */
export function buildAnalyticsRow({ visitorId, event, path, referrer, utm, props } = {}) {
  const visitor = String(visitorId || '')
  if (!VISITOR_RE.test(visitor)) return null
  if (!EVENT_RE.test(String(event || ''))) return null
  const extra = props && typeof props === 'object' ? { ...props } : {}
  const domainId = extra.domainId ? String(extra.domainId).slice(0, 64) : null
  delete extra.domainId
  const metaKeys = Object.keys(extra)
  const row = {
    visitor_id: visitor,
    event,
    path: path ? String(path).slice(0, 200) : null,
    referrer: referrer ? String(referrer).slice(0, 300) : null,
    domain_id: domainId,
  }
  for (const field of UTM_FIELDS) {
    const value = utm && utm[field]
    row[field] = value ? String(value).slice(0, 80) : null
  }
  if (metaKeys.length) {
    // meta 只收短标量，避免把大对象塞进库里
    const meta = {}
    for (const key of metaKeys) {
      const value = extra[key]
      if (typeof value === 'string') meta[key] = value.slice(0, 120)
      else if (typeof value === 'number' || typeof value === 'boolean' || value === null) meta[key] = value
    }
    if (Object.keys(meta).length) row.meta = meta
  }
  return row
}

/** 当前浏览器 id；第一次调用时生成并记住 */
export function ensureVisitorId() {
  let id = storageGet(VISITOR_KEY)
  if (id && VISITOR_RE.test(id)) return id
  try {
    id = globalThis.crypto?.randomUUID?.() || `v-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
  } catch {
    id = `v-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
  }
  id = String(id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
  if (!VISITOR_RE.test(id)) id = `v-${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`.slice(0, 64)
  storageSet(VISITOR_KEY, id)
  return id
}

/** 读 UTM：先看本次 URL（有新 utm 就覆盖存下来），再退回过期内的本地记录 */
export function readUtm() {
  const fresh = utmFromSearch(window.location.search || '')
  if (Object.keys(fresh).length) {
    storageSet(UTM_KEY, JSON.stringify({ ...fresh, ts: Date.now() }))
    return fresh
  }
  try {
    const saved = JSON.parse(storageGet(UTM_KEY) || 'null')
    if (!saved || typeof saved !== 'object') return {}
    if (Date.now() - Number(saved.ts || 0) > UTM_TTL) return {}
    const out = {}
    for (const field of UTM_FIELDS) {
      if (saved[field]) out[field] = String(saved[field])
    }
    return out
  } catch {
    return {}
  }
}

/**
 * 下单 / 兑换时带给服务端的归因（POST /api/vibepay/purchase、/api/afdian/claim）：
 * visitor_id 与首次 UTM。服务端核单成功写 paid 事件时回填，失败不会影响下单。
 */
export function readAttribution() {
  return { visitor_id: ensureVisitorId(), utm: readUtm() }
}

/** 上报一个事件。永远不抛错；本地模式 / 没配数据库直接返回；paid 只允许服务端写 */
export function track(event, props = {}) {
  if (typeof window === 'undefined') return
  if (SERVER_ONLY_EVENTS.includes(event)) return
  if (config.provider !== 'postgrest' || !config.base) return
  let row
  try {
    row = buildAnalyticsRow({
      visitorId: ensureVisitorId(),
      event,
      path: props.path || window.location.hash || window.location.pathname,
      referrer: window.document?.referrer || null,
      utm: readUtm(),
      props,
    })
  } catch {
    return
  }
  if (!row) return
  try {
    const headers = {
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    }
    if (config.key) {
      headers.apikey = config.key
      headers.Authorization = `Bearer ${config.key}`
    }
    fetch(`${config.base}/analytics_events`, {
      method: 'POST',
      headers,
      body: JSON.stringify(row),
      keepalive: true,
    }).catch(() => {})
  } catch {
    /* fetch 不可用（旧浏览器 / 被拦截）：忽略 */
  }
}
