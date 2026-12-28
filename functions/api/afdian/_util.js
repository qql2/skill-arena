/**
 * 爱发电接入共享工具（Cloudflare Pages Functions）
 * ---------------------------------------------------------------------------
 * 只在服务端运行：MD5 签名、query-order 回查、JSON 响应。
 * 不依赖 Node API，Workers 运行时直接可用。
 */

const K = [
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]
const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]

const rotl = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0

/** 纯 JS MD5（UTF-8 输入，小写 hex 输出）。Workers WebCrypto 不提供 MD5。 */
export function md5(input) {
  const bytes = new TextEncoder().encode(String(input))
  const len = bytes.length
  const bitLen = len * 8
  const padded = (((len + 8) >> 6) + 1) << 6
  const buf = new Uint8Array(padded)
  buf.set(bytes)
  buf[len] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(padded - 8, bitLen >>> 0, true)
  view.setUint32(padded - 4, Math.floor(bitLen / 0x100000000) >>> 0, true)

  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476
  const M = new Uint32Array(16)

  for (let offset = 0; offset < padded; offset += 64) {
    for (let i = 0; i < 16; i += 1) M[i] = view.getUint32(offset + i * 4, true)
    let A = a0
    let B = b0
    let C = c0
    let D = d0
    for (let i = 0; i < 64; i += 1) {
      let F
      let g
      if (i < 16) {
        F = (B & C) | (~B & D)
        g = i
      } else if (i < 32) {
        F = (D & B) | (~D & C)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        F = B ^ C ^ D
        g = (3 * i + 5) % 16
      } else {
        F = C ^ (B | ~D)
        g = (7 * i) % 16
      }
      const tmp = D
      D = C
      C = B
      B = (B + rotl((A + F + K[i] + M[g]) >>> 0, S[i])) >>> 0
      A = tmp
    }
    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }

  const out = new Uint8Array(16)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, a0, true)
  dv.setUint32(4, b0, true)
  dv.setUint32(8, c0, true)
  dv.setUint32(12, d0, true)
  return [...out].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 按爱发电规则生成签名请求体：sign = md5(token + 'params' + params + 'ts' + ts + 'user_id' + user_id) */
export function buildSignedBody({ token, userId, params, ts }) {
  const paramsStr = typeof params === 'string' ? params : JSON.stringify(params)
  const sign = md5(`${token}params${paramsStr}ts${ts}user_id${userId}`)
  return { user_id: userId, params: paramsStr, ts, sign }
}

/** 回查订单（权威数据源）。env 需提供 AFDIAN_USER_ID / AFDIAN_API_TOKEN。 */
export async function afdianQueryOrder({ env, orderNo }) {
  if (!env?.AFDIAN_USER_ID || !env?.AFDIAN_API_TOKEN) {
    throw new Error('爱发电凭证未配置')
  }
  const ts = Math.floor(Date.now() / 1000)
  const body = buildSignedBody({
    token: env.AFDIAN_API_TOKEN,
    userId: env.AFDIAN_USER_ID,
    params: { out_trade_no: orderNo },
    ts,
  })
  const res = await fetch('https://afdian.com/api/open/query-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`爱发电订单查询 HTTP ${res.status}`)
  const payload = await res.json()
  if (Number(payload?.ec) !== 200) {
    throw new Error(`爱发电订单查询失败：${payload?.em || payload?.ec || 'unknown'}`)
  }
  return payload
}

export function findOrder(payload, orderNo) {
  const list = payload?.data?.list
  if (!Array.isArray(list)) return null
  return list.find((o) => String(o?.out_trade_no || '') === String(orderNo)) || null
}

/** 从 webhook 请求体里取订单（JSON 或 form 的 data 字段） */
export function parseWebhookOrder(text) {
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    try {
      const form = new URLSearchParams(text)
      const raw = form.get('data')
      if (raw) payload = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (payload?.data?.type && payload.data.type !== 'order') return null
  return payload?.data?.order || null
}

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

export function cleanOrderNo(raw) {
  const s = String(raw || '').trim()
  return /^[A-Za-z0-9_-]{8,64}$/.test(s) ? s : ''
}

export async function supabaseRpc({ env, fn, body }) {
  const base = String(env?.SUPABASE_URL || '').replace(/\/+$/, '')
  const key = env?.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !key) throw new Error('Supabase 服务端配置缺失')
  const res = await fetch(`${base}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: key,
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body || {}),
  })
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (!res.ok) {
    const err = new Error(data?.message || `数据库调用失败 HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return data
}
