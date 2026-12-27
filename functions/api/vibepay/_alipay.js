/**
 * 支付宝「即刻收」直连（Vibe Pay）共享工具（Cloudflare Pages Functions）
 * ---------------------------------------------------------------------------
 * 只在服务端运行：RSA2 签名/验签、PEM 处理、响应节点原始串提取、网关调用、
 * 配置读取、JWT 取当前用户。私钥只在 Pages 机密里，绝不进前端/仓库。
 *
 * 文档：https://aipay.alipay.com/docs/vibe-pay/nowpay/direct/nowpay-direct.html
 * 网关：https://openapi.alipay.com/gateway.do
 */

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/* ------------------------------------------------------------------ 编码小工具 */

function b64ToBytes(b64) {
  const bin = atob(String(b64 || '').replace(/\s+/g, ''))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToB64(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

function derLength(n) {
  if (n < 0x80) return [n]
  const bytes = []
  let v = n
  while (v > 0) {
    bytes.unshift(v & 0xff)
    v >>= 8
  }
  return [0x80 | bytes.length, ...bytes]
}

/** PKCS#1 RSA 私钥 DER → PKCS#8 DER（WebCrypto 只认 PKCS#8） */
export function pkcs1PrivateToPkcs8(pkcs1) {
  const version = new Uint8Array([0x02, 0x01, 0x00])
  const algorithm = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ])
  const octet = concatBytes(new Uint8Array([0x04, ...derLength(pkcs1.length)]), pkcs1)
  const inner = concatBytes(version, algorithm, octet)
  return concatBytes(new Uint8Array([0x30, ...derLength(inner.length)]), inner)
}

/** PKCS#1 RSA 公钥 DER → SPKI DER（WebCrypto 只认 SPKI） */
export function pkcs1PublicToSpki(pkcs1) {
  const algorithm = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ])
  const bitString = concatBytes(
    new Uint8Array([0x03, ...derLength(pkcs1.length + 1), 0x00]),
    pkcs1,
  )
  const inner = concatBytes(algorithm, bitString)
  return concatBytes(new Uint8Array([0x30, ...derLength(inner.length)]), inner)
}

/**
 * 解析 PEM。支持：
 *   -----BEGIN PRIVATE KEY----- / -----BEGIN RSA PRIVATE KEY-----
 *   -----BEGIN PUBLIC KEY-----  / -----BEGIN RSA PUBLIC KEY-----
 * 以及没有头尾的纯 base64（支付宝密钥工具常见导出形态）。
 * 环境变量里的 `\n` 字面量会先还原成换行。
 */
export function parsePem(raw) {
  const text = String(raw || '').replace(/\\n/g, '\n').trim()
  const m = /-----BEGIN ([A-Z0-9 ]+)-----\s*([\s\S]*?)\s*-----END \1-----/.exec(text)
  if (m) return { type: m[1], der: b64ToBytes(m[2]) }
  const body = text.replace(/\s+/g, '')
  if (body && /^[A-Za-z0-9+/=]+$/.test(body)) return { type: '', der: b64ToBytes(body) }
  throw new Error('密钥格式无法识别：不是有效的 PEM/base64')
}

async function importPrivateKey(pem) {
  const { type, der } = parsePem(pem)
  const algo = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
  const candidates =
    type === 'RSA PRIVATE KEY' ? [pkcs1PrivateToPkcs8(der)] : [der, pkcs1PrivateToPkcs8(der)]
  for (const pkcs8 of candidates) {
    try {
      return await crypto.subtle.importKey('pkcs8', pkcs8, algo, false, ['sign'])
    } catch {
      // 试下一种格式
    }
  }
  throw new Error('应用私钥无法解析：需要 PKCS#8 或 PKCS#1 的 RSA 私钥')
}

async function importPublicKey(pem) {
  const { type, der } = parsePem(pem)
  const algo = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
  const candidates =
    type === 'RSA PUBLIC KEY' ? [pkcs1PublicToSpki(der)] : [der, pkcs1PublicToSpki(der)]
  for (const spki of candidates) {
    try {
      return await crypto.subtle.importKey('spki', spki, algo, false, ['verify'])
    } catch {
      // 试下一种格式
    }
  }
  throw new Error('支付宝公钥无法解析：需要 SPKI 或 PKCS#1 的 RSA 公钥')
}

/* ------------------------------------------------------------------ 签名 / 验签 */

/** 支付宝签名串：去掉 sign 与空值，按 key 字典序拼 k=v&…（值不做 URL 编码） */
export function buildSignContent(params) {
  return Object.keys(params || {})
    .filter((k) => k !== 'sign' && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&')
}

export async function rsa2Sign(message, privateKeyPem) {
  const key = await importPrivateKey(privateKeyPem)
  const sig = await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, key, encoder.encode(String(message)))
  return bytesToB64(new Uint8Array(sig))
}

export async function rsa2Verify(message, signB64, publicKeyPem) {
  try {
    const key = await importPublicKey(publicKeyPem)
    return await crypto.subtle.verify(
      { name: 'RSASSA-PKCS1-v1_5' },
      key,
      b64ToBytes(signB64),
      encoder.encode(String(message)),
    )
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ 时间 / 节点 */

/** 支付宝公共参数 timestamp：yyyy-MM-dd HH:mm:ss，Asia/Shanghai */
export function beijingTimestamp(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
}

/** 解析 Asia/Shanghai 的 yyyy-MM-dd HH:mm:ss（或 ISO 串）→ Date；无效返回 null */
export function parseAlipayTime(value) {
  const s = String(value || '').trim()
  if (!s) return null
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
    const d = new Date(`${s.replace(' ', 'T')}+08:00`)
    return Number.isNaN(d.getTime()) ? null : d
  }
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? null : d
}

export function alipayTimeToIso(value) {
  const d = parseAlipayTime(value)
  return d ? d.toISOString() : null
}

/**
 * 从网关原始响应文本里取出业务节点的**原始 JSON 子串**（验签必须用原文）。
 * 例：{"alipay_aipay_nowpaydirect_purchase_consult_response":{...},"sign":"..."}
 * → 返回 {...} 的精确文本。
 */
export function extractJsonNodeValue(rawText, key) {
  const raw = String(rawText || '')
  const needle = `"${key}"`
  const at = raw.indexOf(needle)
  if (at < 0) return null
  let i = at + needle.length
  while (i < raw.length && /\s/.test(raw[i])) i += 1
  if (raw[i] !== ':') return null
  i += 1
  while (i < raw.length && /\s/.test(raw[i])) i += 1
  if (raw[i] !== '{') return null
  const start = i
  let depth = 0
  let inString = false
  let escaped = false
  for (; i < raw.length; i += 1) {
    const ch = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return raw.slice(start, i + 1)
    }
  }
  return null
}

export function responseNodeKey(method) {
  return `${String(method || '').replace(/\./g, '_')}_response`
}

export class AlipayError extends Error {
  constructor(message, info = {}) {
    super(message)
    this.name = 'AlipayError'
    this.code = info.code || ''
    this.subCode = info.subCode || ''
    this.subMsg = info.subMsg || ''
    this.status = info.status || 0
  }
}

/** 验签并解析网关响应；code 非 10000 抛 AlipayError（带 sub_code） */
export async function parseGatewayResponse(rawText, method, alipayPublicKeyPem) {
  let payload
  try {
    payload = JSON.parse(rawText)
  } catch {
    throw new AlipayError('支付宝响应不是合法 JSON')
  }
  const nodeKey = responseNodeKey(method)
  const nodeRaw = extractJsonNodeValue(rawText, nodeKey)
  if (!nodeRaw) throw new AlipayError('支付宝响应缺少业务节点')
  const sign = typeof payload?.sign === 'string' ? payload.sign : ''
  if (!sign) throw new AlipayError('支付宝响应缺少签名')
  const valid = await rsa2Verify(nodeRaw, sign, alipayPublicKeyPem)
  if (!valid) throw new AlipayError('支付宝响应验签失败')
  let node
  try {
    node = JSON.parse(nodeRaw)
  } catch {
    throw new AlipayError('支付宝业务节点解析失败')
  }
  if (String(node.code) !== '10000') {
    throw new AlipayError(node.sub_msg || node.msg || '支付宝接口调用失败', {
      code: String(node.code || ''),
      subCode: node.sub_code || '',
      subMsg: node.sub_msg || '',
    })
  }
  return node
}

/* ------------------------------------------------------------------ 配置 / 网关 */

export function readVibePayConfig(env) {
  const appId = String(env?.ALIPAY_APP_ID || '').trim()
  const privateKey = String(env?.ALIPAY_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim()
  const alipayPublicKey = String(env?.ALIPAY_PUBLIC_KEY || '').replace(/\\n/g, '\n').trim()
  const productId = String(env?.ALIPAY_NOWPAY_PRODUCT_ID || '').trim()
  const missing = []
  if (!appId) missing.push('ALIPAY_APP_ID')
  if (!privateKey) missing.push('ALIPAY_PRIVATE_KEY')
  if (!alipayPublicKey) missing.push('ALIPAY_PUBLIC_KEY')
  if (!productId) missing.push('ALIPAY_NOWPAY_PRODUCT_ID')
  const gateway = String(env?.ALIPAY_GATEWAY || 'https://openapi.alipay.com/gateway.do').trim()
  const callbackUrl = String(env?.ALIPAY_CALLBACK_URL || '').trim()
  return { configured: missing.length === 0, missing, appId, privateKey, alipayPublicKey, productId, gateway, callbackUrl }
}

export function isVibePayConfigured(env) {
  return readVibePayConfig(env).configured
}

/** 组装 form 参数并签名（提供 timestamp 参数便于单测） */
export async function buildGatewayForm({ appId, privateKey, method, bizContent, timestamp }) {
  const params = {
    app_id: appId,
    method,
    format: 'JSON',
    charset: 'UTF-8',
    sign_type: 'RSA2',
    timestamp: timestamp || beijingTimestamp(),
    version: '1.0',
    biz_content: typeof bizContent === 'string' ? bizContent : JSON.stringify(bizContent),
  }
  const sign = await rsa2Sign(buildSignContent(params), privateKey)
  return { ...params, sign }
}

export async function callGateway({ gateway, appId, privateKey, alipayPublicKey, method, bizContent }) {
  const form = await buildGatewayForm({ appId, privateKey, method, bizContent })
  let res
  try {
    res = await fetch(gateway, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams(form).toString(),
    })
  } catch (err) {
    throw new AlipayError(`连不上支付宝网关：${err?.message || '网络错误'}`, { status: 0 })
  }
  const text = await res.text()
  if (!res.ok) throw new AlipayError(`支付宝网关 HTTP ${res.status}`, { status: res.status })
  return parseGatewayResponse(text, method, alipayPublicKey)
}

/** 调一次即刻收直连接口（配置缺失抛 NOT_CONFIGURED） */
export async function callVibePay({ env, method, bizContent }) {
  const cfg = readVibePayConfig(env)
  if (!cfg.configured) {
    throw new AlipayError(`支付宝收款尚未配置：缺少 ${cfg.missing.join('、')}`, {
      code: 'NOT_CONFIGURED',
      status: 503,
    })
  }
  return callGateway({
    gateway: cfg.gateway,
    appId: cfg.appId,
    privateKey: cfg.privateKey,
    alipayPublicKey: cfg.alipayPublicKey,
    method,
    bizContent,
  })
}

/** 只保留前端需要的档位字段（不泄露 management_url / 其它内部链接） */
export function sanitizeChargingOptions(node) {
  const list = Array.isArray(node?.charging_options) ? node.charging_options : []
  return list.map((o) => ({
    sku_id: String(o?.sku_id || ''),
    display_name: String(o?.display_name || ''),
    price: String(o?.price || ''),
    duration_period: String(o?.duration_period || ''),
  }))
}

/** 支付完成后的回跳页：默认当前站点 /#/plan；必须是 HTTPS，否则不传 */
export function resolveCallbackUrl(request, env) {
  const explicit = String(env?.ALIPAY_CALLBACK_URL || '').trim()
  if (explicit) return explicit
  try {
    const origin = new URL(request.url).origin
    if (origin.startsWith('https://')) return `${origin}/#/plan`
  } catch {
    // ignore
  }
  return ''
}

/* ------------------------------------------------------------------ 鉴权 / 数据 */

/** 用 Supabase service_role 校验用户 JWT，返回 auth 用户对象或 null */
export async function currentUser(env, token) {
  const base = String(env?.SUPABASE_URL || '').replace(/\/+$/, '')
  const key = env?.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !key || !token) return null
  const res = await fetch(`${base}/auth/v1/user`, {
    headers: { apikey: key, Authorization: `Bearer ${token}` },
  })
  if (!res.ok) return null
  return res.json().catch(() => null)
}

export function bearerToken(request) {
  const auth = request.headers.get('Authorization') || ''
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
}

/** 记一条 purchase.create 请求台账（service_role）。失败只记日志，不阻断支付 */
export async function insertVibePayPurchase({ env, row }) {
  const base = String(env?.SUPABASE_URL || '').replace(/\/+$/, '')
  const key = env?.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !key) throw new Error('Supabase 服务端配置缺失')
  const res = await fetch(`${base}/rest/v1/vibepay_purchases`, {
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
    throw new Error(`记录购买请求失败 HTTP ${res.status} ${text.slice(0, 200)}`)
  }
}

/**
 * 付费成功埋点去重（0022）：原子占用该用户最近一条「尚未记过 paid」的购买台账。
 * 只有把 paid_recorded_at 从 null 改成时间的那个请求才拿到台账行（其余返回 null），
 * 所以弹窗轮询 / 多标签并发调 status 也只会记一条 paid。
 * 返回行里带下单时的 visitor_id 与 utm_*，用于回填 paid 事件的来源归因。
 */
export async function claimVibepayPaidOrder({ env, userId }) {
  const base = String(env?.SUPABASE_URL || '').replace(/\/+$/, '')
  const key = env?.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !key || !userId) return null
  const headers = { apikey: key, Authorization: `Bearer ${key}` }
  const select =
    'out_request_no,user_id,sku_id,duration_period,display_name,price,visitor_id,utm_source,utm_medium,utm_campaign,utm_content,utm_term'
  const listUrl =
    `${base}/rest/v1/vibepay_purchases?user_id=eq.${encodeURIComponent(userId)}` +
    `&paid_recorded_at=is.null&order=created_at.desc&limit=1&select=${select}`
  const listed = await fetch(listUrl, { headers })
  if (!listed.ok) return null
  const rows = await listed.json().catch(() => null)
  const row = Array.isArray(rows) ? rows[0] : null
  if (!row?.out_request_no) return null
  const patchUrl =
    `${base}/rest/v1/vibepay_purchases?out_request_no=eq.${encodeURIComponent(row.out_request_no)}` +
    '&paid_recorded_at=is.null'
  const patched = await fetch(patchUrl, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ paid_recorded_at: new Date().toISOString() }),
  })
  if (!patched.ok) return null
  const claimed = await patched.json().catch(() => null)
  return Array.isArray(claimed) && claimed.length ? claimed[0] : null
}

export const textEncoder = encoder
export const textDecoder = decoder
