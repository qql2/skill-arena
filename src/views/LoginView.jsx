/**
 * 登录 / 注册页
 * ---------------------------------------------------------------------------
 * 只在「走数据库 + 配了认证地址」时出现（见 src/db/config.js 的 VITE_AUTH）。
 *
 * 注册闸门在数据库，前端只负责显示：
 *   · 是否需要邀请码由 app_settings.signup_invite_required 决定（改一行就翻，不用部署）
 *   · 就算有人绕过界面直接打 /auth/v1/signup，一次性邮箱、同域名洪水、
 *     邀请码（开关打开时）都会在 auth.users 的 before insert 触发器里被拦
 */

import { useEffect, useState } from 'react'
import { useApp } from '../lib/store.jsx'
import { track } from '../lib/analytics.js'
import { Button, Card, TextField } from '../ui/index.jsx'

export default function LoginView() {
  const app = useApp()
  // 深链接要真能用：#/signup 直接进注册模式，分享出去、刷新、回退都不该退回登录
  const modeFromHash = () => (/^#\/?signup\b/.test(window.location.hash || '') ? 'signup' : 'signin')
  const [mode, setMode] = useState(modeFromHash) // signin | signup
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [invite, setInvite] = useState('')
  // 默认按「要邀请码」渲染：配置还没读回来时不给错预期
  // 三态：null = 配置还没读回来（此时不显示邀请码框、也不拦），true / false = 已知
  // 之前默认 true 会让「页面刚打开就手快注册」的人被误拦一句「注册需要邀请码」
  const [inviteRequired, setInviteRequired] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const isSignup = mode === 'signup'
  const showInvite = inviteRequired === true
  // 注册不做任何人机验证：验证框依赖 challenges.cloudflare.com 这个第三方脚本，
  // 该域名在部分网络出口被拦截时脚本既不成功也不报错，按钮会永久禁用、用户毫无办法。
  // 前端因此彻底不引入外部脚本，防滥用统一交给 auth.users 的 before insert 触发器
  // （一次性邮箱、同域名注册量限流、邀请码）与邮箱确认。


  // 注册开关是运行时配置：内测阶段开着邀请码，开放注册后关掉，界面跟着变
  useEffect(() => {
    let alive = true
    Promise.resolve((app.cloudAccount || app.db?.account)?.signupConfig?.())
      .then((cfg) => {
        if (!alive) return
        if (typeof cfg?.invite_required === 'boolean') setInviteRequired(cfg.invite_required)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [app.db])

  // 用户一动手就把上一次的红字收掉：空表点一次登录，红字会一直挂在那儿，
  // 看着像「明明填了还说没填」
  const editField = (setter) => (next) => {
    setter(next)
    if (error) setError(null)
  }

  const switchMode = (next) => {
    setMode(next)
    setError(null)
    setNotice(null)
    setPassword('')
    // 地址栏跟着走：用 replaceState 不触发 hashchange，也不额外压历史栈
    try {
      const target = `#/${next === 'signup' ? 'signup' : 'login'}`
      if (window.location.hash !== target) window.history.replaceState(null, '', target)
    } catch {
      /* 极端环境禁用 history 时忽略，不影响功能 */
    }
  }

  /**
   * 密码管理器 / 浏览器自动填充只改 DOM，不派发 input 事件：
   * state 里还是空串，用户明明看着框里填好了，点登录却被回一句「邮箱和密码都要填」。
   * 提交前一律以框里的实际值为准，读不到才退回 state。
   */
  const pickValue = (form, selector, fallback, index = 0) => {
    const el = form?.querySelectorAll(selector)?.[index]
    const live = typeof el?.value === 'string' ? el.value : ''
    return live || fallback
  }

  const submit = async (event) => {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const emailNow = pickValue(form, 'md-outlined-text-field[type="email"]', email)
    const passwordNow = pickValue(form, 'md-outlined-text-field[type="password"]', password)
    const inviteNow = showInvite
      ? pickValue(form, 'md-outlined-text-field', invite, 2)
      : invite
    // 回写 state：后面重发邮件、找回密码都读 state
    if (emailNow !== email) setEmail(emailNow)
    if (passwordNow !== password) setPassword(passwordNow)
    if (inviteNow !== invite) setInvite(inviteNow)

    if (!emailNow.trim() || !passwordNow) {
      setError(new Error('邮箱和密码都要填'))
      return
    }
    if (isSignup && showInvite && !inviteNow.trim()) {
      setError(new Error('注册需要邀请码：没有的话先找站长要一个'))
      return
    }
    // 注册不做人机验证：没有验证框，也就没有「先过验证」这道拦截
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      if (isSignup) {
        const result = await app.signUp(emailNow.trim(), passwordNow, inviteNow.trim())
        track('signup', { needsConfirm: Boolean(result?.needsConfirm) })
        if (result?.needsConfirm) {
          // 没有会话 = 等确认邮件。直接把他带到登录页：邮箱已填好，
          // 点完邮件链接回来只需要输密码，不用再从头找注册入口。
          const addr = result.email || emailNow.trim()
          switchMode('signin')
          setEmail(addr)
          setNotice({
            text: `确认邮件已发到 ${addr}。如果这个邮箱以前注册过，系统不会重复发信——那就直接去登录，或用「忘记密码」重设。`,
            resendTo: addr,
          })
        }
        // 有 session 的情况下 store 会自动切到主界面，这里不用做事
      } else {
        // 登录不做任何人机验证：邮箱密码直接提交
        await app.signIn(emailNow.trim(), passwordNow)
        track('login')
      }
      setPassword('')
    } catch (err) {
      setError(err)
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  /** 重发确认邮件：邮件进垃圾箱 / 链接过期 / 填错邮箱时的自助出口 */
  const resend = async (addr) => {
    if (busy || !addr) return
    setBusy(true)
    setError(null)
    try {
      await app.resendConfirm(addr)
      setNotice({ text: `已重发到 ${addr}，1 分钟内到。`, resendTo: addr })
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const forgot = async () => {
    if (busy) return
    if (!email.trim()) {
      setError(new Error('先填邮箱，再点“忘记密码”'))
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await app.requestPasswordReset(email.trim())
      setNotice({ text: `如果 ${email.trim()} 注册过，重置邮件已发出。` })
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="login-page">
      <form className="login-box" onSubmit={submit}>
        <div className="login-brand">
          <span className="m3-app-bar__logo" aria-hidden="true" />
          <span className="md-typescale-headline-small">Skill Arena</span>
        </div>

        <div className="login-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={!isSignup}
            className={`login-tab${isSignup ? '' : ' is-active'}`}
            onClick={() => switchMode('signin')}
          >
            登录
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isSignup}
            className={`login-tab${isSignup ? ' is-active' : ''}`}
            onClick={() => switchMode('signup')}
          >
            注册
          </button>
        </div>

        <Card variant="outlined" className="stack">
          <TextField
            label="邮箱"
            type="email"
            autoComplete="username"
            value={email}
            onValueChange={editField(setEmail)}
          />

          <TextField
            label={isSignup ? '密码（至少 8 位）' : '密码'}
            type="password"
            autoComplete={isSignup ? 'new-password' : 'current-password'}
            value={password}
            onValueChange={editField(setPassword)}
          />

          {isSignup && showInvite && (
            <TextField
              label="邀请码"
              autoComplete="off"
              value={invite}
              onValueChange={editField(setInvite)}
            />
          )}

          {error && (
            <div
              role="alert"
              className="md-typescale-body-medium"
              style={{
                background: 'var(--md-sys-color-error-container)',
                color: 'var(--md-sys-color-on-error-container)',
                borderRadius: 'var(--md-sys-shape-corner-small)',
                padding: '10px 12px',
              }}
            >
              {error.message || String(error)}
            </div>
          )}

          {notice && (
            <div
              role="status"
              className="md-typescale-body-medium"
              style={{
                background: 'var(--md-sys-color-secondary-container)',
                color: 'var(--md-sys-color-on-secondary-container)',
                borderRadius: 'var(--md-sys-shape-corner-small)',
                padding: '10px 12px',
              }}
            >
              <div>{notice.text}</div>
              {notice.resendTo && (
                <div style={{ marginTop: 10 }}>
                  <Button
                    variant="tonal"
                    onClick={() => resend(notice.resendTo)}
                    disabled={busy}
                  >
                    重发确认邮件
                  </Button>
                </div>
              )}
            </div>
          )}

          <Button variant="filled" type="submit" loading={busy}>
            {busy ? (isSignup ? '注册中…' : '登录中…') : isSignup ? '注册并进入' : '登录'}
          </Button>

        </Card>

        <p className="md-typescale-body-small text-faint login-foot">
          <a href="#/demo">先看示例技巧库</a>
        </p>

        {!isSignup && (
          <p className="md-typescale-body-small text-faint login-foot">
            <button
              type="button"
              className="login-foot-link"
              onClick={forgot}
              disabled={busy}
            >
              忘记密码
            </button>
          </p>
        )}

        {import.meta.env.DEV && (
          <p className="md-typescale-body-small text-faint login-foot">
            {app.db?.describe}
            {app.authBase ? ` · 认证：${app.authBase}` : ''}
          </p>
        )}
      </form>
    </main>
  )
}
