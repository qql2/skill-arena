/**
 * POST /api/agent-session
 * 「交给你的 AI」：给当前登录用户签发一条独立 AI 会话的一次性交接码。
 *
 * 为什么不让网页直接把 access token 给 AI：
 *   - Supabase access token 约 1 小时就过期，过期后 AI 只能停下让用户重新复制；
 *   - 直接共用网页会话的 refresh token 会因轮换互相作废（把网页登录顶掉）。
 *
 * 做法：用 service_role 调 GoTrue Admin 的 /admin/generate_link（magiclink），
 * 拿回一次性 hashed_token 交给 AI；AI 用 /verify 换出自己独立的
 * access_token + refresh_token（之后由 SAA CLI 自动续期，不再打扰用户）。
 *
 * 请求头：Authorization: Bearer <当前登录用户的 Supabase access token>
 * 响应：{ ok: true, token_hash, verification_type }（绝不返回任何长期密钥）
 */
const NO_STORE = { 'Cache-Control': 'no-store' }

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE },
  })
}

function fail(status, message) {
  return json({ ok: false, message }, status)
}

function bearerToken(request) {
  const auth = request.headers.get('Authorization') || ''
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
}

function supabaseConfig(env) {
  return {
    base: String(env?.SUPABASE_URL || '').replace(/\/+$/, ''),
    key: String(env?.SUPABASE_SERVICE_ROLE_KEY || ''),
  }
}

/** 用 service_role 校验当前用户 JWT，返回 auth 用户对象或 null */
async function currentUser(base, key, token) {
  try {
    const res = await fetch(`${base}/auth/v1/user`, {
      headers: { apikey: key, Authorization: `Bearer ${token}` },
    })
    if (!res.ok) return null
    return await res.json().catch(() => null)
  } catch {
    return null
  }
}

export async function onRequestPost({ request, env }) {
  const token = bearerToken(request)
  if (!token) return fail(401, '请先登录后再使用「交给你的 AI」')

  const { base, key } = supabaseConfig(env)
  if (!base || !key) {
    console.error('[agent-session] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 未配置')
    return fail(503, '服务端未配置好，暂时无法生成 AI 连接')
  }

  const user = await currentUser(base, key, token)
  if (!user?.id) return fail(401, '登录状态已失效，请重新登录再试')
  if (!user?.email) return fail(400, '当前账号没有绑定邮箱，暂时无法生成 AI 连接')

  let linkRes
  try {
    linkRes = await fetch(`${base}/auth/v1/admin/generate_link`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: key,
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ type: 'magiclink', email: user.email }),
    })
  } catch (err) {
    console.error('[agent-session] generate_link network failed', err?.message)
    return fail(502, '生成 AI 连接失败，请稍后重试')
  }

  const data = await linkRes.json().catch(() => null)
  const tokenHash = String(data?.hashed_token || data?.properties?.hashed_token || '').trim()
  if (!linkRes.ok || !tokenHash) {
    console.error(
      '[agent-session] generate_link failed',
      linkRes.status,
      data?.error_code || data?.code || data?.msg || '',
    )
    if (linkRes.status === 429) return fail(429, '点得太频繁了，等一会儿再点「一键复制」')
    return fail(502, '生成 AI 连接失败，请稍后重试')
  }

  return json({
    ok: true,
    token_hash: tokenHash,
    verification_type: String(data?.verification_type || 'magiclink'),
  })
}

export async function onRequestGet() {
  return json({ ok: false, message: 'method not allowed' }, 405)
}