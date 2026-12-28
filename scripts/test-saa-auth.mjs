/**
 * SAA 交接码 + 自动续期闭环测试（Node / bash 双引擎，本地 mock GoTrue + PostgREST）。
 * 不连真库、不写任何外部数据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NODE_CLI = join(ROOT, 'agent-skill/saa/scripts/saa.mjs')
const BASH_CLI = join(ROOT, 'agent-skill/saa/scripts/saa.sh')
const PUBLISHABLE = 'sb_publishable_test_key'

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
const makeJwt = (expOffsetSec) =>
  `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    role: 'authenticated',
    sub: 'user-1',
    exp: Math.floor(Date.now() / 1000) + expOffsetSec,
  })}.sig`

function makeState({ initialOffset = 3600, force401Once = false } = {}) {
  const state = {
    initialAccess: makeJwt(initialOffset),
    currentAccess: '',
    expectedRefresh: 'refresh-token-phase-1-abcdefghijklmnop',
    calls: { verify: 0, refresh: 0, rest: 0 },
    seenAuth: [],
    force401Once,
    first401Done: false,
  }
  state.currentAccess = state.initialAccess
  return state
}

function startMock(state) {
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url, 'http://127.0.0.1')
      const path = url.pathname.replace(/^\/rest\/v1(?=\/)/, '')
      const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      const apikey = String(req.headers.apikey || '')
      const auth = String(req.headers.authorization || '')

      if (path === '/auth/v1/verify') {
        state.calls.verify += 1
        if (apikey !== PUBLISHABLE) return send(401, { msg: 'bad apikey' })
        const body = raw ? JSON.parse(raw) : {}
        if (body.type !== 'magiclink' || body.token_hash !== 'good-hash') {
          return send(403, { msg: 'invalid or expired' })
        }
        return send(200, {
          access_token: state.initialAccess,
          refresh_token: state.expectedRefresh,
          expires_in: 3600,
          token_type: 'bearer',
          user: { id: 'user-1' },
        })
      }

      if (path === '/auth/v1/token' && url.searchParams.get('grant_type') === 'refresh_token') {
        state.calls.refresh += 1
        if (apikey !== PUBLISHABLE) return send(401, { msg: 'bad apikey' })
        const body = raw ? JSON.parse(raw) : {}
        if (body.refresh_token !== state.expectedRefresh) return send(400, { msg: 'refresh_token_not_found' })
        state.currentAccess = makeJwt(3600)
        state.expectedRefresh = 'refresh-token-phase-2-abcdefghijklmnop'
        return send(200, {
          access_token: state.currentAccess,
          refresh_token: state.expectedRefresh,
          expires_in: 3600,
          token_type: 'bearer',
          user: { id: 'user-1' },
        })
      }

      // PostgREST mock：只认当前有效 access token
      state.calls.rest += 1
      state.seenAuth.push(auth)
      const expected = `Bearer ${state.currentAccess}`
      if (auth !== expected) return send(401, { message: 'JWT expired' })
      if (state.force401Once && !state.first401Done) {
        state.first401Done = true
        return send(401, { message: 'JWT expired (forced once)' })
      }
      if (path === '/domain_stats') {
        return send(200, [{ domain_id: 'demo', domain_name: '示例', emoji: '📁', is_active: true, technique_count: 0, battle_count: 0, tag_count: 0, last_battle_at: null }])
      }
      if (path === '/domains') return send(200, [{ id: 'demo', image_url: null }])
      return send(200, [])
    })
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, port: server.address().port })))
}

function runCli(engine, args, { home, baseUrl }) {
  const cmd = engine === 'node' ? process.execPath : 'bash'
  const script = engine === 'node' ? NODE_CLI : BASH_CLI
  const env = { ...process.env, HOME: home, SAA_URL: `${baseUrl}/rest/v1` }
  for (const k of ['SAA_KEY', 'SAA_ANON_KEY', 'SAA_KEY_CRED', 'SAA_ANON_CRED', 'SAA_REFRESH_FILE']) delete env[k]
  return new Promise((ok) => {
    const child = spawn(cmd, [script, ...args], { env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('close', (code) => ok({ code, stdout, stderr }))
  })
}

function prepareHome(baseUrl) {
  const home = mkdtempSync(join(tmpdir(), 'saa-home-'))
  const saaDir = join(home, '.saa')
  mkdirSync(saaDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(saaDir, 'url'), `${baseUrl}/rest/v1\n`)
  writeFileSync(join(saaDir, 'anon'), PUBLISHABLE)
  return { home, saaDir }
}

async function handoffThenDomains(engine, options) {
  const state = makeState(options)
  const { server, port } = await startMock(state)
  const baseUrl = `http://127.0.0.1:${port}`
  const { home, saaDir } = prepareHome(baseUrl)
  try {
    const handoff = await runCli(engine, ['handoff', 'good-hash'], { home, baseUrl })
    assert.equal(handoff.code, 0, `${engine} handoff failed: ${handoff.stderr}`)
    const hout = JSON.parse(handoff.stdout)
    assert.equal(hout.ok, true)
    assert.equal(hout.role, 'authenticated')
    assert.equal(hout.auto_refresh, true)
    assert.ok(!handoff.stdout.includes('refresh-token-'), `${engine} 输出泄漏 refresh token`)
    assert.ok(!handoff.stderr.includes('refresh-token-'))

    const domains = await runCli(engine, ['domains'], { home, baseUrl })
    assert.equal(domains.code, 0, `${engine} domains failed: ${domains.stderr}`)
    assert.equal(JSON.parse(domains.stdout)[0].id, 'demo')
    assert.ok(state.calls.refresh >= 1, `${engine} 应触发过 refresh`)

    const key = readFileSync(join(saaDir, 'key'), 'utf8')
    const refresh = readFileSync(join(saaDir, 'refresh'), 'utf8')
    assert.equal(key, state.currentAccess)
    assert.equal(refresh, state.expectedRefresh)
    assert.notEqual(key, state.initialAccess)
    assert.equal(statSync(join(saaDir, 'key')).mode & 0o777, 0o600)
    assert.equal(statSync(join(saaDir, 'refresh')).mode & 0o777, 0o600)
    assert.ok(!domains.stdout.includes(key), '输出泄漏 access token')
    assert.ok(!domains.stderr.includes(key))
    return { state, calls: state.calls }
  } finally {
    server.close()
    rmSync(home, { recursive: true, force: true })
  }
}

test('Node 引擎：交接码换会话后，access token 快过期会自动续期', async () => {
  const { calls } = await handoffThenDomains('node', { initialOffset: 30 })
  assert.equal(calls.verify, 1)
  assert.ok(calls.refresh >= 1)
})

test('bash 引擎：交接码换会话后，access token 快过期会自动续期', async () => {
  const { calls } = await handoffThenDomains('bash', { initialOffset: 30 })
  assert.equal(calls.verify, 1)
  assert.ok(calls.refresh >= 1)
})

for (const engine of ['node', 'bash']) {
  test(`${engine} 引擎：请求遇 401 时强制刷新并重试一次`, async () => {
    const state = makeState({ initialOffset: 3600, force401Once: true })
    const { server, port } = await startMock(state)
    const baseUrl = `http://127.0.0.1:${port}`
    const { home } = prepareHome(baseUrl)
    try {
      const handoff = await runCli(engine, ['handoff', 'good-hash'], { home, baseUrl })
      assert.equal(handoff.code, 0, handoff.stderr)
      const domains = await runCli(engine, ['domains'], { home, baseUrl })
      assert.equal(domains.code, 0, domains.stderr)
      assert.equal(JSON.parse(domains.stdout)[0].id, 'demo')
      assert.equal(state.calls.refresh, 1)
      assert.ok(state.calls.rest >= 2, '应先 401 再重试成功')
      assert.equal(readFileSync(join(home, '.saa', 'refresh'), 'utf8'), state.expectedRefresh)
    } finally {
      server.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
}

for (const engine of ['node', 'bash']) {
  test(`${engine} 引擎：坏交接码给出可执行提示且不写 key`, async () => {
    const state = makeState({ initialOffset: 3600 })
    const { server, port } = await startMock(state)
    const baseUrl = `http://127.0.0.1:${port}`
    const { home, saaDir } = prepareHome(baseUrl)
    try {
      const res = await runCli(engine, ['handoff', 'bad-hash'], { home, baseUrl })
      assert.notEqual(res.code, 0)
      assert.match(res.stderr, /重新点网页/)
      assert.throws(() => statSync(join(saaDir, 'key')))
    } finally {
      server.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
}