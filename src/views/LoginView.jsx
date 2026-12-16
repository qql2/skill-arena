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
import Turnstile, { turnstileEnabled } from '../ui/Turnstile.jsx'
import { Button, Card, TextField } from '../ui/index.jsx'

export default function LoginView() {
  const app = useApp()
  const [mode, setMode] = useState('signin') // signin | signup
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [invite, setInvite] = useState('')
  // 默认按「要邀请码」渲染：配置还没读回来时不给错预期
  // 三态：null = 配置还没读回来（此时不显示邀请码框、也不拦），true / false = 已知
  // 之前默认 true 会让「页面刚打开就手快注册」的人被误拦一句「注册需要邀请码」
  const [inviteRequired, setInviteRequired] = useState(null)
  // 是否要过人机验证也走服务端配置（app_settings.signup_captcha_required）：
  // 前端若用编译期常量硬判，一旦服务端 captcha 被关掉就会死锁（永远要 token 却拿不到）
  const [captchaRequired, setCaptchaRequired] = useState(true)
  const [captchaError, setCaptchaError] = useState(false)
  const [captchaToken, setCaptchaToken] = useState('')
  const [captchaKey, setCaptchaKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const isSignup = mode === 'signup'
  const showInvite = inviteRequired === true
  const captchaOn = turnstileEnabled() && captchaRequired
  // 服务端要验证码、前端却没配 site key：谁点都过不去，直接说清是部署配置问题
  const captchaBroken = captchaRequired && !turnstileEnabled()

  // token 是一次性的：每次提交后无论成败都换一张新的
  const resetCaptcha = () => {
    setCaptchaToken('')
    setCaptchaError(false)
    setCaptchaKey((k) => k + 1)
  }

  // 注册开关是运行时配置：内测阶段开着邀请码，开放注册后关掉，界面跟着变
  useEffect(() => {
    let alive = true
    Promise.resolve(app.db?.account?.signupConfig?.())
      .then((cfg) => {
        if (!alive) return
        if (typeof cfg?.invite_required === 'boolean') setInviteRequired(cfg.invite_required)
        if (typeof cfg?.captcha_required === 'boolean') setCaptchaRequired(cfg.captcha_required)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [app.db])

  const switchMode = (next) => {
    setMode(next)
    setError(null)
    setNotice(null)
    setPassword('')
  }

  const submit = async (event) => {
    event.preventDefault()
    if (busy) return
    if (!email.trim() || !password) {
      setError(new Error('邮箱和密码都要填'))
      return
    }
    if (isSignup && showInvite && !invite.trim()) {
      setError(new Error('注册需要邀请码：没有的话先找站长要一个'))
      return
    }
    if (captchaBroken) {
      setError(new Error('本站没配好人机验证（缺 site key），暂时没法注册或登录，请联系站长'))
      return
    }
    if (captchaOn && !captchaToken) {
      setError(new Error('先完成上面的人机验证'))
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      if (isSignup) {
        const result = await app.signUp(email.trim(), password, invite.trim(), captchaToken)
        if (result?.needsConfirm) {
          // 没有会话 = 等确认邮件。直接把他带到登录页：邮箱已填好，
          // 点完邮件链接回来只需要输密码，不用再从头找注册入口。
          const addr = result.email || email.trim()
          switchMode('signin')
          setEmail(addr)
          setNotice({
            text: `确认邮件已发到 ${addr}。`,
            resendTo: addr,
          })
        }
        // 有 session 的情况下 store 会自动切到主界面，这里不用做事
      } else {
        await app.signIn(email.trim(), password, captchaToken)
      }
      setPassword('')
    } catch (err) {
      setError(err)
      setPassword('')
    } finally {
      resetCaptcha()
      setBusy(false)
    }
  }

  /** 重发确认邮件：邮件进垃圾箱 / 链接过期 / 填错邮箱时的自助出口 */
  const resend = async (addr) => {
    if (busy || !addr) return
    if (captchaOn && !captchaToken) {
      setError(new Error('先完成上面的人机验证'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await app.resendConfirm(addr, captchaToken)
      setNotice({ text: `已重发到 ${addr}，1 分钟内到。`, resendTo: addr })
    } catch (err) {
      setError(err)
    } finally {
      resetCaptcha()
      setBusy(false)
    }
  }

  const forgot = async () => {
    if (busy) return
    if (!email.trim()) {
      setError(new Error('先填邮箱，再点“忘记密码”'))
      return
    }
    if (captchaOn && !captchaToken) {
      setError(new Error('先完成上面的人机验证'))
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await app.requestPasswordReset(email.trim(), captchaToken)
      setNotice({ text: `如果 ${email.trim()} 注册过，重置邮件已发出。` })
    } catch (err) {
      setError(err)
    } finally {
      resetCaptcha()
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
            onValueChange={setEmail}
          />

          <TextField
            label={isSignup ? '密码（至少 8 位）' : '密码'}
            type="password"
            autoComplete={isSignup ? 'new-password' : 'current-password'}
            value={password}
            onValueChange={setPassword}
          />

          {isSignup && showInvite && (
            <TextField
              label="邀请码"
              autoComplete="off"
              value={invite}
              onValueChange={setInvite}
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
                  <Button variant="tonal" onClick={() => resend(notice.resendTo)} disabled={busy}>
                    重发确认邮件
                  </Button>
                </div>
              )}
            </div>
          )}

          {captchaOn && (
            <Turnstile
              onToken={setCaptchaToken}
              resetKey={captchaKey}
              onError={() => setCaptchaError(true)}
            />
          )}

          {captchaOn && captchaError && (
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
              人机验证没加载出来（可能是网络或代理挡住了 Cloudflare）。刷新页面重试；
              一直不行就直接联系站长，别一直点注册。
            </div>
          )}

          <Button variant="filled" type="submit" loading={busy}>
            {busy ? (isSignup ? '注册中…' : '登录中…') : isSignup ? '注册并进入' : '登录'}
          </Button>

          {!isSignup && (
            <button type="button" className="login-link" onClick={forgot} disabled={busy}>
              忘记密码
            </button>
          )}
        </Card>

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
