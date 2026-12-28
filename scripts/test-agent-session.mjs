import test from 'node:test'
import assert from 'node:assert/strict'

import { onRequestPost, onRequestGet } from '../functions/api/agent-session.js'

const ENV = {
  SUPABASE_URL: 'https://abc.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_service_key',
}

function req(token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {}
  return new Request('https://arena.example/api/agent-session', { method: 'POST', headers })
}

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function withFetch(handler, fn) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = original
  }
}

test('未带 token → 401，且不调用 Supabase', async () => {
  await withFetch(
    () => {
      throw new Error('should not fetch')
    },
    async (calls) => {
      const res = await onRequestPost({ request: req(''), env: ENV })
      assert.equal(res.status, 401)
      const body = await res.json()
      assert.equal(body.ok, false)
      assert.equal(calls.length, 0)
    },
  )
})

test('登录用户 → 用 service_role 生成 magiclink 交接码，返回 token_hash 且不泄漏邮箱/密钥', async () => {
  await withFetch(
    (url, init) => {
      if (url.endsWith('/auth/v1/user')) {
        assert.equal(init.headers.Authorization, 'Bearer user-jwt')
        assert.equal(init.headers.apikey, ENV.SUPABASE_SERVICE_ROLE_KEY)
        return jsonRes({ id: 'user-1', email: 'me@example.com' })
      }
      if (url.endsWith('/auth/v1/admin/generate_link')) {
        assert.equal(init.method, 'POST')
        assert.equal(init.headers.apikey, ENV.SUPABASE_SERVICE_ROLE_KEY)
        assert.equal(init.headers.Authorization, `Bearer ${ENV.SUPABASE_SERVICE_ROLE_KEY}`)
        assert.deepEqual(JSON.parse(init.body), { type: 'magiclink', email: 'me@example.com' })
        return jsonRes({
          hashed_token: 'hash_abc',
          verification_type: 'magiclink',
          action_link: 'https://abc.supabase.co/auth/v1/verify?token=...',
        })
      }
      throw new Error(`unexpected fetch ${url}`)
    },
    async (calls) => {
      const res = await onRequestPost({ request: req('user-jwt'), env: ENV })
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('Cache-Control'), 'no-store')
      const text = await res.text()
      assert.doesNotMatch(text, /me@example\.com/)
      assert.doesNotMatch(text, /service_key/)
      const body = JSON.parse(text)
      assert.deepEqual(body, { ok: true, token_hash: 'hash_abc', verification_type: 'magiclink' })
      assert.equal(calls.length, 2)
    },
  )
})

test('用户 token 失效 → 401', async () => {
  await withFetch(
    () => jsonRes({ msg: 'invalid JWT' }, 401),
    async () => {
      const res = await onRequestPost({ request: req('bad-jwt'), env: ENV })
      assert.equal(res.status, 401)
      assert.equal((await res.json()).ok, false)
    },
  )
})

test('generate_link 失败 → 502 且不把上游错误原文原样抛给前端', async () => {
  await withFetch(
    (url) => {
      if (url.endsWith('/auth/v1/user')) return jsonRes({ id: 'u1', email: 'me@example.com' })
      return jsonRes({ msg: 'internal secret detail', error_code: 'unexpected_failure' }, 500)
    },
    async () => {
      const res = await onRequestPost({ request: req('user-jwt'), env: ENV })
      assert.equal(res.status, 502)
      const text = await res.text()
      assert.doesNotMatch(text, /internal secret detail/)
      assert.equal(JSON.parse(text).ok, false)
    },
  )
})

test('服务端缺环境变量 → 503', async () => {
  const res = await onRequestPost({ request: req('user-jwt'), env: {} })
  assert.equal(res.status, 503)
})

test('GET 不支持 → 405', async () => {
  const res = await onRequestGet()
  assert.equal(res.status, 405)
})