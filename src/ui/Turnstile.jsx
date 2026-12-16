/**
 * Cloudflare Turnstile 人机验证
 * ---------------------------------------------------------------------------
 * site key 是公开值（会出现在 HTML 里），不是密钥；secret 只在服务端。
 * 但它是「每个部署各自一把」的：开源/售卖版本不带任何站点的 key，
 * 构建时用 VITE_TURNSTILE_SITE_KEY 注入；没注入就不渲染 widget。
 *
 * 注意：服务端若还开着 captcha 校验，前端没有 key 会让注册永远失败 ——
 * 所以 LoginView 会先检查并直接说清原因，而不是让用户对着按钮反复点。
 */

import { useEffect, useRef } from 'react'

export const TURNSTILE_SITE_KEY = String(
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_TURNSTILE_SITE_KEY) || '',
).trim()

export const turnstileEnabled = () => Boolean(TURNSTILE_SITE_KEY)

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

function loadScript() {
  if (window.turnstile) return Promise.resolve()
  const existing = document.querySelector(`script[src="${SCRIPT_SRC}"]`)
  if (existing) {
    return new Promise((resolve) => {
      existing.addEventListener('load', () => resolve())
      // 已经加载完但 window.turnstile 还没挂上：轮询几次兜住竞态
      let tries = 0
      const tick = setInterval(() => {
        if (window.turnstile || ++tries > 40) {
          clearInterval(tick)
          resolve()
        }
      }, 100)
    })
  }
  return new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = SCRIPT_SRC
    s.async = true
    s.defer = true
    s.onload = () => resolve()
    s.onerror = () => reject(new Error('人机验证组件加载失败，检查网络后重试'))
    document.head.appendChild(s)
  })
}

export default function Turnstile({ onToken, resetKey = 0, theme = 'auto', onError }) {
  const box = useRef(null)
  // 用 ref 存回调：父组件每次渲染都新建函数，不该因此重建 widget
  const cb = useRef(onToken)
  const onErr = useRef(onError)
  useEffect(() => {
    cb.current = onToken
    onErr.current = onError
  }, [onToken, onError])

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return undefined
    let widgetId = null
    let dead = false

    loadScript()
      .then(() => {
        if (dead || !box.current || !window.turnstile) return
        box.current.innerHTML = ''
        widgetId = window.turnstile.render(box.current, {
          sitekey: TURNSTILE_SITE_KEY,
          theme,
          callback: (token) => cb.current?.(token),
          'expired-callback': () => cb.current?.(''),
          // 验证失败（网络、代理、指纹被拒）：清 token 并让上层给一句人话，
          // 否则用户只看到 widget 里的「故障排除」，点提交永远是「先完成人机验证」
          'error-callback': () => {
            cb.current?.('')
            onErr.current?.()
          },
        })
      })
      .catch(() => {
        cb.current?.('')
        onErr.current?.()
      })

    return () => {
      dead = true
      if (widgetId && window.turnstile) {
        try {
          window.turnstile.remove(widgetId)
        } catch {
          /* 组件已卸载，忽略 */
        }
      }
    }
  }, [resetKey, theme])


  if (!TURNSTILE_SITE_KEY) return null
  return <div className="login-turnstile" ref={box} />
}
