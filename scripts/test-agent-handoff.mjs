import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildAgentPrompt,
  MASKED_TOKEN,
  saaUrlFromBase,
  shellQuote,
} from '../src/lib/agent-handoff.js'

test('SAA_URL 从 PostgREST 地址推导', () => {
  assert.equal(saaUrlFromBase('https://abc.supabase.co/rest/v1'), 'https://abc.supabase.co')
  assert.equal(saaUrlFromBase('https://abc.supabase.co/rest/v1/'), 'https://abc.supabase.co')
  assert.equal(saaUrlFromBase('https://abc.supabase.co/'), 'https://abc.supabase.co')
  assert.equal(saaUrlFromBase('http://localhost:3000'), 'http://localhost:3000')
})

test('shellQuote 处理单引号', () => {
  assert.equal(shellQuote("abc'def"), "'abc'\\''def'")
  assert.equal(shellQuote(''), "''")
})

test('指令自包含：写入地址/网关 key，用一次性交接码兑换独立会话并自动续期', () => {
  const p = buildAgentPrompt({
    url: 'https://abc.supabase.co/rest/v1',
    handoffHash: 'one-time-hash-abc',
    anonKey: 'sb_publishable_x',
  })
  assert.match(p, /github\.com\/qql2\/skill-arena\/archive\/refs\/heads\/main\.tar\.gz/)
  assert.match(p, /install\.sh \. --no-check/)
  assert.match(p, /https:\/\/abc\.supabase\.co/)
  assert.match(p, /printf '%s\\n' 'https:\/\/abc\.supabase\.co' > ~\/\.saa\/url/)
  assert.match(p, /printf '%s' 'sb_publishable_x' > ~\/\.saa\/anon/)
  assert.match(p, /bash skills\/saa\/scripts\/saa handoff 'one-time-hash-abc'/)
  assert.match(p, /~\/\.saa\/refresh/)
  assert.match(p, /自动续期/)
  assert.match(p, /chmod 600 ~\/\.saa\/url ~\/\.saa\/anon/)
  // 不再把 access token 直接写进 ~/.saa/key，也没有旧的每条命令环境变量前缀要求
  assert.doesNotMatch(p, /> ~\/\.saa\/key/)
  assert.doesNotMatch(p, /SAA_ANON_KEY=/)
  assert.match(p, /bash skills\/saa\/scripts\/saa check --deep/)
})

test('遮罩串不会当真实凭证写进复制文本', () => {
  const preview = buildAgentPrompt({
    url: 'https://abc.supabase.co',
    handoffHash: MASKED_TOKEN,
  })
  assert.match(preview, /复制时自动写入一次性交接码/)
  assert.doesNotMatch(preview, /eyJ/)
})

test('没有 anonKey 时不写 ~/.saa/anon', () => {
  const p = buildAgentPrompt({ url: 'https://abc.supabase.co', handoffHash: 'h' })
  assert.doesNotMatch(p, /> ~\/\.saa\/anon/)
  assert.match(p, /bash skills\/saa\/scripts\/saa handoff 'h'/)
  assert.match(p, /chmod 600 ~\/\.saa\/url/)
})