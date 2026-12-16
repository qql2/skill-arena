/**
 * 邮件链接落地页（#/verify?token_hash=…&type=…）
 * ---------------------------------------------------------------------------
 * 处理三种邮件：
 *   · type=signup        注册确认 → 换到会话，直接进站（不设中间页、不要「立即进入」按钮）
 *   · type=recovery      重置密码 → 换到会话，再让用户设新密码，设完直接进站
 *   · type=email_change  换邮箱确认 → 换到会话，直接进站
 *
 * 为什么不留「邮箱已验证」那种结果页：确认链接本身就是用户点过来的动作，
 * 再看一屏「恭喜、点这里进入」纯属多一步；换 token 成功即跳。
 *
 * 为什么不用 GoTrue 的默认链接：直连 /auth/v1/verify 会 302 把 access_token
 * 塞进 URL fragment，而这个应用的 hash 路由已经占用了 fragment（#/xxx），
 * 结果就是白屏。所以模板里改成本站路由 + token_hash，由前端调 /verify 换 token。
 *
 * token 是一次性的：换过就失效，刷新页面会报「链接已用过」，这是对的。
 */

import { useEffect, useRef, useState } from 'react'
import { useApp } from '../lib/store.jsx'
import { DEFAULT_ROUTE_PATH } from '../lib/route.js'
import { Button, Card, TextField } from '../ui/index.jsx'

const TYPE_LABEL = {
  signup: '邮箱确认',
  recovery: '重置密码',
  email_change: '更换邮箱',
  magiclink: '登录',
  invite: '邀请',
}

export default function ResetPasswordView({ route, navigate }) {
  const app = useApp()
  const tokenHash = route.params.get('token_hash') || ''
  const type = route.params.get('type') || 'signup'

  const [phase, setPhase] = useState('verifying') // verifying | set-password | error
  const [error, setError] = useState(null)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const started = useRef(false) // 防 React 严格模式重复消费一次性 token

  /** 进站且不留回退：用 replace，避免返回键回到已被消费掉的验证地址 */
  const enterReplacing = () => {
    window.location.replace(`#/${DEFAULT_ROUTE_PATH}`)
  }

  useEffect(() => {
    if (!tokenHash) {
      setError(new Error('链接不完整（缺少 token），请重新点开邮件里的按钮，或回到登录页再申请一次。'))
      setPhase('error')
      return
    }
    if (started.current) return
    started.current = true
    app
      .verifyToken(tokenHash, type)
      .then(() => {
        if (type === 'recovery') {
          setPhase('set-password')
          return
        }
        // 确认 / 换邮箱 / 免密登录：换到会话就直接进站，中间不插屏
        enterReplacing()
      })
      .catch((err) => {
        setError(err)
        setPhase('error')
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenHash, type])

  const save = async (event) => {
    event.preventDefault()
    if (busy) return
    if (password.length < 8) {
      setError(new Error('密码至少 8 位'))
      return
    }
    if (password !== confirm) {
      setError(new Error('两次输入的密码不一样'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await app.updatePassword(password)
      enterReplacing()
    } catch (err) {
      setError(err)
      setBusy(false)
    }
  }

  return (
    <main className="login-page">
      <div className="login-box">
        <div className="login-brand">
          <span className="m3-app-bar__logo" aria-hidden="true" />
          <span className="md-typescale-headline-small">Skill Arena</span>
        </div>

        <Card variant="outlined" className="stack">
          {phase === 'verifying' && (
            <p className="md-typescale-body-medium text-muted">
              正在验证{TYPE_LABEL[type] || '链接'}…
            </p>
          )}

          {phase === 'set-password' && (
            <form className="stack" onSubmit={save}>
              <p className="md-typescale-title-medium">设置新密码</p>
              <p className="md-typescale-body-medium text-muted">至少 8 位。</p>
              <TextField
                label="新密码"
                type="password"
                autoComplete="new-password"
                value={password}
                onValueChange={setPassword}
              />
              <TextField
                label="再输一次"
                type="password"
                autoComplete="new-password"
                value={confirm}
                onValueChange={setConfirm}
              />
              {error && (
                <div
                  role="alert"
                  className="md-typescale-body-medium"
                  style={{
                    background: 'var(--md-sys-color-error-container)',
                    color: 'var(--md-sys-color-on-error-container)',
                    borderRadius: 'var(--md-sys-shape-corner-small, 8px)',
                    padding: '10px 12px',
                  }}
                >
                  {error.message || String(error)}
                </div>
              )}
              <Button variant="filled" type="submit" loading={busy}>
                {busy ? '保存中…' : '保存新密码'}
              </Button>
            </form>
          )}

          {phase === 'error' && (
            <>
              <p className="md-typescale-title-medium">这个链接用不了了</p>
              <div
                role="alert"
                className="md-typescale-body-medium"
                style={{
                  background: 'var(--md-sys-color-error-container)',
                  color: 'var(--md-sys-color-on-error-container)',
                  borderRadius: 'var(--md-sys-shape-corner-small, 8px)',
                  padding: '10px 12px',
                }}
              >
                {error?.message || String(error)}
              </div>
              <p className="md-typescale-body-medium text-muted">
                回登录页重新发一封就行。
              </p>
              <Button variant="tonal" onClick={() => app.signOut().finally(() => navigate(DEFAULT_ROUTE_PATH))}>
                回登录页
              </Button>
            </>
          )}
        </Card>
      </div>
    </main>
  )
}
