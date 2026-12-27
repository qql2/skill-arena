/**
 * 服务端「付费成功」埋点（Cloudflare Pages Functions，2026-12-27）
 * ---------------------------------------------------------------------------
 * 只允许服务端在「支付确认成功」的唯一可信点写 analytics_events(event='paid')：
 *   · 爱发电 webhook：回查 query-order status=2，且留言邮箱命中首次自动开通（already_claimed=false）
 *   · 爱发电 claim：回查 query-order status=2，且本次真的把订单绑到当前账号（already_claimed=false）
 *   · 支付宝即刻收 status：purchase.consult 返回 decision=ALLOW 且本次权益确有变化
 * 前端 track() 不再上报 paid（SERVER_ONLY_EVENTS），避免重复计数或被伪造；
 * 数据库 0022 也把 anon/authenticated 的 INSERT 策略收紧为不能写 paid（只有 service_role 能写）。
 *
 * 归因：下单 / 兑换请求带上浏览器 localStorage 的 visitor_id(sa_vid) 与首次 UTM(sa_utm)，
 * 核单成功时回填到 paid 行；拿不到 visitor_id 时用合法的 srv_<hash> 占位（满足表上正则）。
 * 失败一律吞掉（只 console.error），绝不影响支付主流程。
 */

import { md5 } from './afdian/_util.js'

const VISITOR_RE = /^[A-Za-z0-9_-]{8,64}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UTM_FIELDS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']

/** 合法的浏览器 visitor_id（localStorage sa_vid）才收；否则返回 null */
export function cleanVisitorId(raw) {
  const value = String(raw ?? '').trim()
  return VISITOR_RE.test(value) ? value : null
}

/**
 * 拿不到浏览器 visitor_id 时的合法占位：`srv_` + md5(seed) = 36 字符，
 * 满足 analytics_events.visitor_ck 的 ^[A-Za-z0-9_-]{8,64}$；同一 seed（订单号）幂等。
 */
export function fallbackVisitorId(seed) {
  return `srv_${md5(`paid|${String(seed ?? '')}`)}`.slice(0, 64)
}

/**
 * 只保留白名单 UTM、去空白、各截 80 字符。
 * 兼容两种入参：订单台账行（平铺 utm_source…）与前端请求体里的 `{ utm: { utm_source… } }`。
 */
export function pickUtm(raw) {
  const src = raw && typeof raw === 'object' ? (raw.utm && typeof raw.utm === 'object' ? raw.utm : raw) : {}
  const out = {}
  for (const field of UTM_FIELDS) {
    const value = src[field]
    if (typeof value === 'string' && value.trim()) out[field] = value.trim().slice(0, 80)
  }
  return out
}

/** 从下单 / 兑换请求体取归因：visitor_id（非法即 null）+ utm_* 平铺（可直接展开写进台账列） */
export function attributionFrom(body) {
  const out = { visitor_id: cleanVisitorId(body?.visitor_id) }
  const utm = pickUtm(body?.utm ?? body)
  for (const field of UTM_FIELDS) out[field] = utm[field] || null
  return out
}

/** meta 只收短标量：字符串截 120、有限数字、布尔、null */
function sanitizeMeta(raw) {
  const meta = {}
  for (const [key, value] of Object.entries(raw || {})) {
    if (typeof value === 'string') meta[key] = value.slice(0, 120)
    else if (typeof value === 'number') {
      if (Number.isFinite(value)) meta[key] = value
    } else if (typeof value === 'boolean' || value === null) meta[key] = value
  }
  return meta
}

/**
 * 拼 analytics_events 的 paid 行（event 固定 'paid'）。
 * visitorId 非法 / 缺失 → fallbackVisitorId(seed)；user_id 只认 uuid，拿不到写 null。
 */
export function buildPaidRow({
  visitorId = null,
  seed = null,
  userId = null,
  utm = null,
  meta = null,
  path = '#/plan',
} = {}) {
  const row = {
    visitor_id: cleanVisitorId(visitorId) || fallbackVisitorId(seed ?? visitorId ?? ''),
    event: 'paid',
    path: path ? String(path).slice(0, 200) : null,
    referrer: null,
    domain_id: null,
    user_id: UUID_RE.test(String(userId || '')) ? String(userId) : null,
  }
  const picked = pickUtm(utm)
  for (const field of UTM_FIELDS) row[field] = picked[field] || null
  const cleanMeta = sanitizeMeta(meta)
  if (Object.keys(cleanMeta).length) row.meta = cleanMeta
  return row
}

/** 写一条 paid 事件（service_role 直写 REST）。永不抛错：失败只记日志并返回 false */
export async function recordPaidEvent({ env, ...args } = {}) {
  try {
    const base = String(env?.SUPABASE_URL || '').replace(/\/+$/, '')
    const key = env?.SUPABASE_SERVICE_ROLE_KEY
    if (!base || !key) return false
    const row = buildPaidRow(args)
    const res = await fetch(`${base}/rest/v1/analytics_events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: key,
        Authorization: `Bearer ${key}`,
        Prefer: 'return=minimal',
      },
      body: JSON.stringify(row),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      console.error('[analytics] paid insert failed', res.status, String(text).slice(0, 200))
      return false
    }
    return true
  } catch (err) {
    console.error('[analytics] paid insert error', err?.message || err)
    return false
  }
}

/** 回查爱发电订单已绑定的账号（webhook 自动开通路径拿不到用户 id 时用；失败返回 null） */
export async function lookupAfdianOrderUser({ env, orderNo } = {}) {
  try {
    const base = String(env?.SUPABASE_URL || '').replace(/\/+$/, '')
    const key = env?.SUPABASE_SERVICE_ROLE_KEY
    if (!base || !key || !orderNo) return null
    const res = await fetch(
      `${base}/rest/v1/afdian_orders?out_trade_no=eq.${encodeURIComponent(orderNo)}&select=claimed_user_id&limit=1`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
    )
    if (!res.ok) return null
    const rows = await res.json().catch(() => null)
    const id = Array.isArray(rows) ? rows[0]?.claimed_user_id : null
    return UUID_RE.test(String(id || '')) ? id : null
  } catch {
    return null
  }
}
