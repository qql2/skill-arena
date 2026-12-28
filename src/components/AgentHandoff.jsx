import { useEffect, useState } from 'react'
import { Button, Dialog } from '../ui/index.jsx'
import { config } from '../db/config.js'
import { buildAgentPrompt, MASKED_TOKEN, saaUrlFromBase } from '../lib/agent-handoff.js'

/**
 * 交给你的 AI：复制一段自包含指令，粘进能执行命令的 AI 就能接管本系统。
 * 复制时用当前登录会话换一枚一次性交接码（/api/agent-session），写进指令文本；
 * AI 用它换出自己的长期会话并自动续期。页面预览用遮罩串代替交接码，不把凭证渲染进 DOM。
 */
async function writeClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 落到下面的兜底
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-1000px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

/** 向 Pages Function 申请一次性交接码（带当前用户的 access token） */
async function requestHandoffHash(token) {
  let res
  try {
    res = await fetch('/api/agent-session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    })
  } catch {
    return { error: 'network' }
  }
  const data = await res.json().catch(() => null)
  if (res.status === 401) return { error: 'expired' }
  if (!res.ok || !data?.token_hash) return { error: 'server', status: res.status }
  return { handoffHash: data.token_hash }
}

export function AgentHandoffDialog({ open, onClose, hasSession = false, getToken }) {
  const [state, setState] = useState('idle')
  const url = saaUrlFromBase(config.cloud.base)
  const anonKey = config.cloud.key || ''
  const ready = Boolean(hasSession && url)

  useEffect(() => {
    if (open) setState('idle')
  }, [open])

  const copy = async () => {
    if (!ready || typeof getToken !== 'function') return
    setState('working')
    const cred = await Promise.resolve()
      .then(() => getToken())
      .catch(() => null)
    if (!cred?.token) {
      setState('expired')
      return
    }
    const handoff = await requestHandoffHash(cred.token)
    if (handoff.error === 'expired') {
      setState('expired')
      return
    }
    if (!handoff.handoffHash) {
      setState('error')
      return
    }
    const prompt = buildAgentPrompt({ url, handoffHash: handoff.handoffHash, anonKey })
    const ok = await writeClipboard(prompt)
    setState(ok ? 'copied' : 'failed')
    if (ok) setTimeout(() => setState('idle'), 2400)
  }

  const preview = buildAgentPrompt({
    url: url || 'https://<你的项目>.supabase.co',
    handoffHash: MASKED_TOKEN,
    anonKey,
  })
  const label =
    state === 'copied'
      ? '已复制'
      : state === 'failed'
        ? '复制失败，请长按选择'
        : state === 'expired'
          ? '登录已过期，请重新登录'
          : state === 'error'
            ? '生成失败，请重试'
            : state === 'working'
              ? '正在生成…'
              : '一键复制'

  return (
    <Dialog
      open={open}
      onClose={onClose}
      headline="交给你的 AI"
      actions={
        <>
          <Button variant="text" onClick={onClose}>
            关闭
          </Button>
          <Button
            variant="filled"
            icon={state === 'copied' ? 'check' : 'copy'}
            disabled={!ready || state === 'working'}
            onClick={copy}
          >
            {label}
          </Button>
        </>
      }
    >
      <div className="agent-handoff">
        {ready ? (
          <>
            <p className="agent-handoff__lead">
              复制这段，粘进能执行命令的 AI（Claude Code、Codex、Cursor、WorkBuddy
              都行）：它会自己装通道，用一次性交接码换一条独立会话并自动续期，不用再手工填
              API Key，也不会一小时后失效。凭证只在复制内容里，本页不显示。
            </p>
            <pre className="agent-handoff__prompt">{preview}</pre>
          </>
        ) : (
          <p className="agent-handoff__lead agent-handoff__warn">
            当前是浏览器本地模式或未登录：数据只存在这台设备里，AI
            连不进来。请先登录云端账号（本机数据按提示同步），再回来点「交给你的 AI」。
          </p>
        )}
      </div>
    </Dialog>
  )
}