/**
 * 认证会话（Supabase Auth / GoTrue 的 REST 接口）
 * ---------------------------------------------------------------------------
 * 只用浏览器原生 fetch，不装 @supabase/supabase-js —— 和 provider 一样保持零厂商 SDK。
 * Supabase Auth 就是普通 REST：
 *
 *   POST {base}/token?grant_type=password        邮箱 + 密码换 token
 *   POST {base}/token?grant_type=refresh_token   用 refresh token 换新 token
 *   POST {base}/logout                           注销（让服务端作废 refresh token）
 *   POST {base}/signup                           注册（带 invite_code，服务端闸门校验）
 *   POST {base}/recover                          发密码重置邮件
 *
 * 会话存在 localStorage（自己常用设备，关掉浏览器再打开还在）。
 * 关于安全性：refresh token 能被 XSS 读走，但这里没有第三方脚本、也没有 innerHTML
 * 注入面，所以代价可接受；真要更保守，把 storage 换成 sessionStorage 即可。
 *
 * 三个容易踩的坑，这里都处理了：
 *   1. 并发刷新：多个请求同时 401 只能刷新一次，否则 refresh token 轮换会互相作废
 *      → 用一个 in-flight promise 串行化
 *   2. refresh token 每次刷新都会轮换 → 新值必须写回存储
 *   3. 时钟偏差 / 请求排队 → 提前 60 秒就刷新，而不是等真的过期
 */

const DEFAULT_STORAGE_KEY = 'ttarena.auth.session'

/** 提前多久刷新（毫秒） */
const REFRESH_MARGIN_MS = 60_000

/** GoTrue 的错误码 → 中文。认不出来就退回服务端原文 */
const AUTH_MESSAGES = {
  invalid_credentials: '邮箱或密码不对',
  invalid_grant: '登录状态已失效，请重新登录',
  email_not_confirmed: '邮箱还没验证：请先点开注册邮件里的确认链接',
  email_exists: '这个邮箱已经注册过了',
  user_not_found: '这个邮箱还没有注册过',
  weak_password: '密码太简单，换一个长一点的',
  signup_disabled: '这个项目已关闭注册：账号要在 Supabase 控制台的 Users 里手动创建',
  email_address_invalid: '这个邮箱地址不被接受，请用常用邮箱（如 QQ / Gmail / 公司邮箱）',
  signup_requires_invite: '注册需要邀请码',
  invite_invalid: '邀请码无效或已用完',
  email_domain_blocked: '这个邮箱域名不支持注册，请用常用邮箱',
  email_domain_flood: '这个邮箱域名今天注册次数已满，请明天再试或换一个邮箱',
  over_request_rate_limit: '请求太频繁，等一两分钟再试',
  over_email_send_rate_limit: '邮件发送太频繁，等一会儿再试',
  otp_expired: '这个链接已经用过或过期了，请重新申请一封邮件',
  token_hash_not_found: '链接不完整（缺 token_hash），请重新点邮件里的按钮',
  verification_failed: '邮箱验证失败，请重新点邮件里的按钮',
  same_password: '新密码不能和旧密码一样，换一个',
  session_not_found: '登录状态已失效，请重新登录',
  refresh_token_not_found: '登录状态已失效，请重新登录',
  captcha_failed: '人机验证没通过，再试一次；一直不行就换网络（代理或 VPN 常被拦）',
  NETWORK: '', // 网络错误自带完整中文提示，见下面 call()
}

/**
 * 服务端原文能不能直接给用户看。
 * 只放行「中文 + 没有技术痕迹 + 确实有信息」的文案；纯英文的
 * Error sending confirmation email 这类句子一律拦下，换成下面的兜底话术。
 */
function isReadableForUser(text) {
  if (!text || typeof text !== 'string') return false
  const s = text.trim()
  if (!s) return false
  if (!/[\u4e00-\u9fa5]/.test(s)) return false
  if (/PGRST|relation|violates|JWT|error_code|unexpected_failure|trace|stack/i.test(s)) return false
  return true
}

/** 错误码认不出来、原文又不适合给用户看时，按接口和状态码说人话 */
function fallbackMessage(path, status) {
  const p = String(path || '')
  if (p.startsWith('/signup')) {
    if (status >= 500) {
      return '注册没成功：确认邮件发不出去。换一个常用邮箱再点一次注册；还是不行就直接去登录，或用「忘记密码」重设。'
    }
    return '注册没成功，稍后再点一次；一直不行就把这条提示和发生时间发给站长。'
  }
  if (p.startsWith('/recover') || p.startsWith('/resend')) {
    return '邮件没发出去：先确认邮箱地址没写错，稍后再点一次。'
  }
  if (p.startsWith('/verify')) {
    return '这个链接没能用上：可能已经点过一次或已过期，回登录页重新申请一封邮件。'
  }
  if (status === 403) return '这个操作被服务端拒绝了：可能是权限不够，或者请求被安全策略拦下'
  if (status === 404) return '要操作的东西不存在，可能已经被删掉了'
  if (status >= 500) return '服务暂时出了点问题，稍后再试；一直不行就联系站长'
  return `操作没成功（服务端返回 ${status}），稍后再试一次`
}

export class AuthError extends Error {
  constructor(message, { code, status, cause } = {}) {
    super(message)
    this.name = 'AuthError'
    this.code = code
    this.status = status
    if (cause) this.cause = cause
  }
}

function safeStorage() {
  try {
    const probe = '__ttarena_probe__'
    window.localStorage.setItem(probe, '1')
    window.localStorage.removeItem(probe)
    return window.localStorage
  } catch {
    return null // 隐私模式 / 禁用了本地存储：会话只留在内存里
  }
}

/**
 * @param {object} opts
 * @param {string} opts.base  认证服务根地址，例如 https://xxx.supabase.co/auth/v1
 * @param {string} [opts.key]  anon key（Supabase 网关要求 apikey 头）
 * @param {Storage} [opts.storage] 默认 localStorage，便于测试注入
 * @param {string} [opts.storageKey]
 */
export function createAuthSession({ base, key = '', storage, storageKey = DEFAULT_STORAGE_KEY } = {}) {
  if (!base) throw new AuthError('缺少认证地址：请设置 VITE_AUTH_URL，或把 VITE_DB_URL 指向 *.supabase.co')

  const store = storage === undefined ? safeStorage() : storage
  const cleanBase = String(base).replace(/\/+$/, '')

  /** @type {null | {accessToken:string, refreshToken:string, expiresAt:number, email:string, userId:string}} */
  let state = null
  /** 正在进行的刷新（并发去重） */
  let refreshing = null
  const listeners = new Set()

  // ---------------------------------------------------------------- 存储
  function readStorage() {
    if (!store) return null
    try {
      const raw = store.getItem(storageKey)
      if (!raw) return null
      const saved = JSON.parse(raw)
      if (!saved || typeof saved !== 'object' || !saved.refreshToken) return null
      return saved
    } catch {
      return null
    }
  }

  function writeStorage(next) {
    if (!store) return
    try {
      if (next) store.setItem(storageKey, JSON.stringify(next))
      else store.removeItem(storageKey)
    } catch {
      /* 存储写不进去（配额/隐私模式）不影响本次会话 */
    }
  }

  // ---------------------------------------------------------------- 事件
  function snapshot() {
    return state ? { ...state } : null
  }

  function emit(event) {
    const snap = snapshot()
    for (const cb of [...listeners]) {
      try {
        cb(snap, event)
      } catch (err) {
        console.error('[auth] 订阅回调出错', err)
      }
    }
  }

  function subscribe(cb) {
    listeners.add(cb)
    return () => listeners.delete(cb)
  }

  function setState(next, event) {
    state = next
    writeStorage(next)
    emit(event)
    return snapshot()
  }

  function clear(event) {
    state = null
    writeStorage(null)
    emit(event)
  }

  // ---------------------------------------------------------------- HTTP
  async function call(path, { method = 'POST', body, token } = {}) {
    const headers = { 'Content-Type': 'application/json' }
    if (key) headers.apikey = key
    if (token) headers.Authorization = `Bearer ${token}`

    let res
    try {
      res = await fetch(`${cleanBase}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (err) {
      throw new AuthError(`连不上认证服务（${cleanBase}）。检查网络，或确认 VITE_AUTH_URL 是否正确。`, {
        code: 'NETWORK',
        cause: err,
      })
    }

    const text = await res.text()
    let payload = null
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = { msg: text.slice(0, 200) }
      }
    }

    if (!res.ok) {
      const code = payload?.error_code || payload?.code || payload?.error || `HTTP_${res.status}`
      const raw = payload?.msg || payload?.error_description || payload?.message || payload?.error
      const message =
        AUTH_MESSAGES[code] ||
        (res.status === 429 ? AUTH_MESSAGES.over_request_rate_limit : '') ||
        (isReadableForUser(raw) ? raw : '') ||
        fallbackMessage(path, res.status)
      throw new AuthError(message, { code, status: res.status })
    }
    return payload
  }

  /** GoTrue 的 token 响应 → 本地会话结构 */
  function sessionFrom(payload) {
    const expiresAt = payload?.expires_at
      ? Number(payload.expires_at) * 1000
      : Date.now() + Number(payload?.expires_in || 3600) * 1000
    return {
      accessToken: payload?.access_token || '',
      refreshToken: payload?.refresh_token || '',
      expiresAt,
      email: payload?.user?.email || '',
      userId: payload?.user?.id || '',
    }
  }

  // ---------------------------------------------------------------- 对外
  /**
   * 开了 CAPTCHA（Turnstile）后，token 要放进 gotrue_meta_security.captcha_token。
   * 字段名以 @supabase/auth-js 的实际请求体为准（不是 gotrue_meta.security，
   * 写成那样服务端只会回 "no captcha_token found"）。
   * 没开 CAPTCHA 时服务端忽略这个字段，所以有 token 就带、没有就不带。
   */
  const withCaptcha = (body, captchaToken) => {
    const token = String(captchaToken || '').trim()
    return token ? { ...body, gotrue_meta_security: { captcha_token: token } } : body
  }

  /** 登录：邮箱 + 密码（+ 人机验证 token） */
  async function signIn(email, password, captchaToken) {
    const payload = await call('/token?grant_type=password', {
      body: withCaptcha(
        { email: String(email || '').trim(), password: String(password || '') },
        captchaToken,
      ),
    })
    if (!payload?.access_token) throw new AuthError('认证服务没有返回 token，请确认地址是不是 Supabase Auth')
    return setState(sessionFrom(payload), { type: 'signed-in' })
  }

  /**
   * 注册：邮箱 + 密码 + 邀请码（+ 人机验证 token）。
   * 闸门在服务端（auth.users 的 before insert 触发器）：没码 / 码用完 / 一次性邮箱 /
   * 同域名注册过多 都会直接抛错，前端拿到的 message 就是中文原因。
   * 若项目开了「邮箱确认」，这里只返回用户、没有 token → 让界面提示去点确认链接。
   */
  async function signUp(email, password, inviteCode, captchaToken) {
    const payload = await call('/signup', {
      body: withCaptcha(
        {
          email: String(email || '').trim(),
          password: String(password || ''),
          data: { invite_code: String(inviteCode || '').trim() },
        },
        captchaToken,
      ),
    })
    if (payload?.access_token) {
      return { session: setState(sessionFrom(payload), { type: 'signed-in' }), needsConfirm: false }
    }
    return { session: null, needsConfirm: true, email: payload?.email || String(email || '').trim() }
  }

  /**
   * 重发注册确认邮件。
   * 用户常见场景：注册完关掉页面、邮件进垃圾箱没看到、链接过期。
   * 服务端限流 30 封/小时，前端不需要额外节流。
   */
  async function resendConfirmation(email, captchaToken) {
    await call('/resend', {
      body: withCaptcha({ type: 'signup', email: String(email || '').trim() }, captchaToken),
    })
  }

  /** 忘记密码：让服务端发重置邮件（需要项目配了自定义 SMTP，否则会报邮件发送失败） */
  async function requestPasswordReset(email, captchaToken) {
    await call('/recover', {
      body: withCaptcha({ email: String(email || '').trim() }, captchaToken),
    })
  }

  /**
   * 邮件链接换会话。
   * 我们的邮件模板把链接写成本站的 `#/verify?token_hash=…&type=…`，点开是前端路由，
   * 前端再拿 token_hash 来换 token —— 不走 GoTrue 的 /verify 直连，因为那条路会 302
   * 把 access_token 塞在 URL fragment 里，而 fragment 已经被 hash 路由占用了。
   *
   * type: signup（注册确认）/ recovery（重置密码）/ email_change（换邮箱）/ magiclink
   */
  async function verifyToken(tokenHash, type = 'signup') {
    const payload = await call('/verify', {
      body: { type, token_hash: String(tokenHash || '').trim() },
    })
    if (!payload?.access_token) {
      throw new AuthError('这个链接已经用过或过期了，请重新申请一封邮件')
    }
    return setState(sessionFrom(payload), { type: 'signed-in' })
  }

  /** 改密码：重置邮件验证完就有会话了（也可用于已登录用户主动改） */
  async function updatePassword(password) {
    if (!state?.accessToken) throw new AuthError('链接还没验证通过，请重新点开邮件里的按钮')
    const pwd = String(password || '')
    if (pwd.length < 8) throw new AuthError('密码至少 8 位')
    await call('/user', { method: 'PUT', token: state.accessToken, body: { password: pwd } })
    return true
  }

  /** 注销：先清本地（界面立刻回登录页），再尽力通知服务端作废 refresh token */
  async function signOut() {
    const token = state?.accessToken
    clear({ type: 'signed-out' })
    if (token) {
      try {
        await call('/logout', { token })
      } catch {
        /* 服务端注销失败不影响本地登出 */
      }
    }
  }

  /** 立即刷新（并发去重）。失败会清掉会话并抛错 */
  async function refreshNow() {
    if (refreshing) return refreshing
    if (!state?.refreshToken) {
      clear({ type: 'expired' })
      return null
    }
    refreshing = (async () => {
      try {
        const payload = await call('/token?grant_type=refresh_token', {
          body: { refresh_token: state.refreshToken },
        })
        // refresh token 会轮换，必须把新值存下来
        return setState(sessionFrom(payload), { type: 'refreshed' })
      } catch (err) {
        clear({ type: 'expired' })
        throw err
      } finally {
        refreshing = null
      }
    })()
    return refreshing
  }

  /**
   * 取一个可用的 access token（快过期就先刷新）。
   * provider 每次请求都调它，所以刷新失败时会返回 null 而不是抛错 ——
   * 让请求照常发出去、由 401 分支统一处理。
   */
  async function getToken() {
    if (!state) return null
    if (Date.now() >= state.expiresAt - REFRESH_MARGIN_MS) {
      try {
        const next = await refreshNow()
        return next?.accessToken || null
      } catch {
        return null
      }
    }
    return state.accessToken
  }

  /** 服务端明确拒绝（刷新后仍 401）→ 丢掉会话，界面回到登录页 */
  function invalidate() {
    if (state) clear({ type: 'expired' })
  }

  /** 启动时从存储恢复（同步、不发网络） */
  function restore() {
    const saved = readStorage()
    if (!saved) return null
    state = saved
    emit({ type: 'restored' })
    return snapshot()
  }

  /** token 是否已过期（含提前量） */
  function isExpiring() {
    return Boolean(state) && Date.now() >= state.expiresAt - REFRESH_MARGIN_MS
  }

  return {
    base: cleanBase,
    signIn,
    signUp,
    requestPasswordReset,
    resendConfirmation,
    verifyToken,
    updatePassword,
    signOut,
    refreshNow,
    getToken,
    invalidate,
    restore,
    snapshot,
    subscribe,
    isExpiring,
  }
}
