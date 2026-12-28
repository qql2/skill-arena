#!/usr/bin/env node
/**
 * saa — Skill Arena 通用技巧竞技场 · Agent CLI（Node 版，零依赖）
 * ---------------------------------------------------------------------------
 * 与 saa.sh 同一条通道的现代实现：同一套命令、同一套输出结构，
 * 抽签/避让/Elo 与网页端算法逐函数一致（见 lib/arena-core.mjs）。
 *
 * 为什么是 CLI 不是 MCP：MCP 的工具 schema 常驻上下文，20+ 命令量级要几千 token；
 * CLI 只在真正执行时占用上下文，在任何能开 shell 的 agent 里都能用，不用起服务。
 *
 * 依赖：Node ≥ 18（内置 fetch）。无 Node 时入口脚本自动回落 bash 版。
 * 输出：stdout 只有 JSON（便于程序消费），提示/告警走 stderr。
 * 安全：密钥只从环境/凭证中心/本地文件读，任何输出都不回显。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

import {
  START_RATING,
  scenarioKeyOf,
  normalizeTagIds,
  pairKeyOf,
  pairAvoidKeepProb,
  eloDelta,
  sortLeaderboard,
  mergeLeaderboardRows,
  mapLeaderboardRow,
  pickTwo,
  buildPool,
} from './lib/arena-core.mjs'

const SELF_DIR = dirname(fileURLToPath(import.meta.url))
const VERSION = '2.0.2'
const DEFAULT_KEY_CRED = 'skill-arena.service_role'
const DEFAULT_ANON_CRED = 'skill-arena.anon_key'
const SAA_DIR = join(homedir(), '.saa')
const ANON_FILE = join(SAA_DIR, 'anon')
const REFRESH_FILE = join(SAA_DIR, 'refresh')
const REFRESH_MARGIN_S = 60

/* ========================================================================== */
/*                                 输出与错误                                  */
/* ========================================================================== */

const out = (obj) => process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`)
const warn = (msg) => process.stderr.write(`⚠️  ${msg}\n`)

class CliError extends Error {
  constructor(message, hint) {
    super(message)
    this.hint = hint
  }
}
const fail = (message, hint) => {
  throw new CliError(message, hint)
}

/* ========================================================================== */
/*                                  参数解析                                   */
/* ========================================================================== */

const ALIASES = { '-d': '--domain', '-n': '--name', '-l': '--limit', '-h': '--help' }
const REPEATABLE = new Set(['--tag', '--exclude'])

/**
 * 解析 `--key value` / `--key=value` / `--flag`。
 * 布尔标记（下一项以 - 开头或没有下一项）记为 true。
 */
function parse(argv) {
  const pos = []
  const opt = {}
  for (let i = 0; i < argv.length; i += 1) {
    let tok = argv[i]
    if (tok === '--') {
      pos.push(...argv.slice(i + 1))
      break
    }
    if (!tok.startsWith('-')) {
      pos.push(tok)
      continue
    }
    tok = ALIASES[tok] || tok
    let key = tok
    let value
    const eq = tok.indexOf('=')
    if (eq > 0) {
      key = tok.slice(0, eq)
      value = tok.slice(eq + 1)
    } else {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        value = next
        i += 1
      } else {
        value = true
      }
    }
    if (REPEATABLE.has(key)) {
      opt[key] = [...(Array.isArray(opt[key]) ? opt[key] : opt[key] ? [opt[key]] : []), value]
    } else {
      opt[key] = value
    }
  }
  return { pos, opt }
}

const str = (v, fallback = '') => (typeof v === 'string' ? v : fallback)
const num = (v, fallback) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}
const bool = (v) => v === true || v === 'true' || v === '1' || v === 'yes'
const csv = (v) =>
  (Array.isArray(v) ? v : v ? [v] : [])
    .flatMap((item) => String(item).split(','))
    .map((s) => s.trim())
    .filter(Boolean)

/* ========================================================================== */
/*                                配置与凭证                                   */
/* ========================================================================== */

function decodeJwt(token) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return null
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

/** JWT 里的 role（service_role / anon / authenticated）；新式 sb_secret_* / sb_publishable_* 没有声明 */
function roleOf(token) {
  const t = String(token || '')
  if (t.startsWith('sb_secret_')) return 'secret-key'
  if (t.startsWith('sb_publishable_')) return 'publishable-key'
  const payload = decodeJwt(t)
  return payload?.role || 'unknown'
}

function credGet(name) {
  if (!name) return null
  const bin = process.env.SAA_CRED_BIN || join(homedir(), '.local', 'bin', 'cred')
  if (!existsSync(bin)) return null
  try {
    const value = execFileSync(bin, ['get', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return value || null
  } catch {
    return null
  }
}

function readKeyFile(path) {
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return null
    return readFileSync(path, 'utf8').replace(/[\s\r\n]/g, '') || null
  } catch {
    return null
  }
}

/**
 * 密钥解析链（先到先用），返回 { key, source }：
 *   SAA_KEY → SAA_KEY_CRED 指定的凭证 → cred 里的 skill-arena.service_role
 *   → ~/.saa/key → ./.saa-key → skill 目录 .saa-key
 * 注意：SAA_KEY 是「角色密钥」（service_role），与网关 apikey 分开，
 * 避免把 anon key 填进来后静默降级成只读（旧脚本的坑）。
 */
function resolveKey() {
  if (process.env.SAA_KEY) return { key: process.env.SAA_KEY.trim(), source: 'env:SAA_KEY' }
  const credName = process.env.SAA_KEY_CRED || DEFAULT_KEY_CRED
  const fromCred = credGet(credName)
  if (fromCred) return { key: fromCred, source: `cred:${credName}` }
  const files = [join(homedir(), '.saa', 'key'), join(process.cwd(), '.saa-key'), join(SELF_DIR, '..', '.saa-key')]
  for (const f of files) {
    const v = readKeyFile(f)
    if (v) return { key: v, source: f.replace(homedir(), '~') }
  }
  return { key: null, source: null }
}

function resolveAnonKey() {
  if (process.env.SAA_ANON_KEY) return { key: process.env.SAA_ANON_KEY.trim(), source: 'env:SAA_ANON_KEY' }
  const fromCred = credGet(process.env.SAA_ANON_CRED || DEFAULT_ANON_CRED)
  if (fromCred) return { key: fromCred, source: `cred:${process.env.SAA_ANON_CRED || DEFAULT_ANON_CRED}` }
  const fromFile = readKeyFile(ANON_FILE)
  if (fromFile) return { key: fromFile, source: ANON_FILE.replace(homedir(), '~') }
  return { key: null, source: null }
}

function readRawUrl() {
  // 地址必须显式给（自建/托管各一份，开源版不预置任何人的项目）
  // 顺序：SAA_URL → ~/.saa/url
  let rawUrl = String(process.env.SAA_URL || '').trim()
  if (!rawUrl) {
    try {
      rawUrl = readFileSync(join(SAA_DIR, 'url'), 'utf8').trim()
    } catch {
      /* 没有这个文件就走提示 */
    }
  }
  return rawUrl.replace(/\/+$/, '')
}

/** 项目根地址（Supabase 项目地址，不含 /rest/v1），供 Auth 兑换/刷新使用 */
function resolveProjectUrl() {
  const raw = readRawUrl()
  if (!raw) {
    fail('缺少数据库地址', [
      'export SAA_URL=https://<你的项目>.supabase.co',
      '（或用 ~/.saa/url 存一份长期地址）',
    ].join('\n'))
  }
  return raw.replace(/\/rest\/v1\/?$/i, '')
}

function loadConfig({ requireKey = true } = {}) {
  let base = readRawUrl()
  if (!base) {
    fail('缺少数据库地址', [
      'export SAA_URL=https://<你的项目>.supabase.co',
      '（或用 ~/.saa/url 存一份长期地址）',
    ].join('\n'))
  }
  if (!/\/rest\/v1$/i.test(base) && /^https?:\/\/[^/]+\.supabase\.co$/i.test(base)) base = `${base}/rest/v1`
  const { key, source } = resolveKey()
  if (requireKey && !key) {
    fail(
      '缺少数据库密钥（service_role）',
      [
        '任选一种：',
        '  1) export SAA_KEY=<service_role key>',
        `  2) ~/.local/bin/cred init --name ${DEFAULT_KEY_CRED} --value-stdin <<< "<key>"`,
        `  3) mkdir -p ~/.saa && echo "<key>" > ~/.saa/key && chmod 600 ~/.saa/key`,
        'Supabase Dashboard → Project Settings → API → service_role',
      ].join('\n'),
    )
  }
  const anon = resolveAnonKey()
  return {
    base,
    key,
    keySource: source,
    anonKey: anon.key || key,
    anonSource: anon.source || 'same-as-key',
    role: roleOf(key),
  }
}

/** 写凭证文件（自动建目录 + 0600 权限，避免 ~/.saa/refresh 被同机其它用户读到） */
function writeSecretFile(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, String(value), { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    /* 权限位不支持就算了，内容已写入 */
  }
}

function readRefreshToken() {
  return readKeyFile(REFRESH_FILE)
}

const WRITE_COMMANDS = new Set([
  'domain-add',
  'domain-edit',
  'domain-delete',
  'tag-add',
  'tag-edit',
  'tag-delete',
  'tech-add',
  'tech-edit',
  'tech-archive',
  'tech-restore',
  'tech-delete',
  'part-add',
  'part-del',
  'vote',
  'skip',
  'avoid-clear',
  'battle-delete',
  'battle-result',
  'import',
  'selftest',
  'image-upload',
  'image-clear',
])

/**
 * 写操作前确认「拿到的确实是能写的角色」，否则给出可执行的解释而不是 401。
 *
 * authenticated（账号 access token）必须放行：库里的策略是按工作区判定的
 * ——domains_insert 允许 owner/member 在自己工作区建库，其余业务表走
 * app_can_write_domain()。真正的边界是 RLS，不是客户端的一刀切。早先这里
 * 只认 service_role，导致普通用户在 CLI 里根本建不了库（报告第 4 条的 403/42501）。
 */
function assertWritable(cfg, command) {
  const role = cfg.role
  if (['service_role', 'secret-key', 'authenticated'].includes(role)) return
  if (bool(process.env.SAA_ALLOW_ANON_WRITE)) {
    warn(`当前密钥角色是 ${role}，已按 SAA_ALLOW_ANON_WRITE 继续（很可能被 RLS 拒绝）`)
    return
  }
  fail(
      `当前密钥角色是 ${role}，不是可写身份 —— 写操作不会生效`,
    [
      `来源：${cfg.keySource || '(未知)'}`,
      'anon / publishable 密钥不代表任何用户，写不进库。',
      '解决：自己一个人的实例用 service_role key（见 saa help 的凭证一节）；',
      '      共享实例用你自己的账号 access token（登录后自动开通工作区，可正常建库）。',
    ].join('\n'),
  )
  void command
}

/* ========================================================================== */
/*                                HTTP（PostgREST）                            */
/* ========================================================================== */

let CFG = null

/** 当前凭证是否适合自动续期：只续 authenticated 用户会话，绝不碰 service_role 等实例密钥 */
function canAutoRefresh() {
  return Boolean(
    CFG &&
      CFG.role === 'authenticated' &&
      CFG.anonSource !== 'same-as-key' &&
      CFG.anonKey &&
      readRefreshToken(),
  )
}

function tokenExpiresAt(token) {
  const payload = decodeJwt(token)
  return Number(payload?.exp) || 0
}

let refreshInFlight = null

/**
 * 用 refresh token 换一对新的 access/refresh token（轮换后写回 ~/.saa）。
 * force=false 只在当前 access token 快过期（60 秒内）时刷新；
 * force=true 用于请求遇到 401 时强制刷新一次。
 */
async function refreshTokens({ force = false } = {}) {
  if (!canAutoRefresh()) return false
  if (!force) {
    const exp = tokenExpiresAt(CFG.key)
    if (!exp || exp - REFRESH_MARGIN_S > Math.floor(Date.now() / 1000)) return false
  }
  if (refreshInFlight) return refreshInFlight
  refreshInFlight = (async () => {
    let refresh = readRefreshToken()
    if (!refresh) return false
    const endpoint = `${projectBase()}/auth/v1/token?grant_type=refresh_token`
    const attempt = async (rt) => {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { apikey: CFG.anonKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: rt }),
          signal: AbortSignal.timeout(20000),
        })
        return res
      } catch {
        return null
      }
    }
    let res = await attempt(refresh)
    if (res && !res.ok) {
      // 并发刷新：另一个进程可能已把 refresh token 轮换掉，读最新值再试一次
      const latest = readRefreshToken()
      if (latest && latest !== refresh) {
        refresh = latest
        res = await attempt(refresh)
      }
    }
    if (!res?.ok) return false
    const data = await res.json().catch(() => null)
    if (!data?.access_token || !data?.refresh_token) return false
    CFG.key = data.access_token
    CFG.role = roleOf(data.access_token)
    writeSecretFile(join(SAA_DIR, 'key'), data.access_token)
    writeSecretFile(REFRESH_FILE, data.refresh_token)
    return true
  })()
    .catch(() => false)
    .finally(() => {
      refreshInFlight = null
    })
  return refreshInFlight
}

async function http(method, path, { body, prefer, timeout = 20000 } = {}) {
  const url = `${CFG.base}/${path}`
  const doFetch = async () => {
    const headers = {
      apikey: CFG.anonKey,
      Authorization: `Bearer ${CFG.key}`,
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (prefer) headers.Prefer = prefer
    try {
      return await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      })
    } catch (err) {
      fail(`网络错误：${err?.message || err}`, `请求地址 ${CFG.base}`)
    }
  }
  await refreshTokens()
  let res = await doFetch()
  if (res.status === 401 && (await refreshTokens({ force: true }))) {
    res = await doFetch()
  }
  const text = await res.text()
  let payload = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = text
    }
  }
  if (!res.ok) {
    const message = payload?.message || payload?.error_description || payload?.error || `HTTP ${res.status}`
    const hint = [payload?.hint, payload?.details, payload?.code && `code=${payload.code}`]
      .filter(Boolean)
      .join(' · ')
    throw Object.assign(new CliError(`HTTP ${res.status}: ${message}`, hint || undefined), {
      status: res.status,
      code: payload?.code,
      body: payload,
    })
  }
  return payload
}

const get = (path, prefer) => http('GET', path, { prefer })
const post = (path, body, prefer = 'return=representation') => http('POST', path, { body, prefer })
const patch = (path, body) => http('PATCH', path, { body, prefer: 'return=representation' })
const del = (path) => http('DELETE', path)

/* ========================================================================== */
/*                            HTTP（Storage 二进制上传）                       */
/* ========================================================================== */

const IMAGE_BUCKET = 'skill-arena'
const IMAGE_MAX_BYTES = 5 * 1024 * 1024
const IMAGE_MIME = new Set(['image/webp', 'image/jpeg', 'image/png', 'image/gif'])
const MIME_EXT = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif' }

/** 项目根地址（去掉 /rest/v1），用于推导 Storage 与公开 URL */
function projectBase() {
  return CFG.base.replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '')
}

function storageBase() {
  const explicit = String(process.env.SAA_STORAGE_URL || '').trim().replace(/\/+$/, '')
  return explicit || `${projectBase()}/storage/v1`
}

/**
 * 公开 URL。
 * 带 ?v=<时间戳>：同路径覆盖（同后缀）时边缘缓存还攥着旧图，加版本号就是新地址
 * → 换图立刻可见，删掉也能立刻失效（对象路径解析时会把 ?v= 去掉）。
 */
function publicObjectUrl(objectPath, version = Date.now()) {
  const encoded = objectPath.split('/').map(encodeURIComponent).join('/')
  return `${storageBase()}/object/public/${IMAGE_BUCKET}/${encoded}?v=${version}`
}

/** 按文件头识别图片真实类型，不信任扩展名（上传口必须自己把关） */
function sniffImageMime(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif'
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(8, 12).toString('latin1') === 'WEBP'
  ) return 'image/webp'
  return ''
}

async function storageUpload(objectPath, bytes, mime) {
  const url = `${storageBase()}/object/${IMAGE_BUCKET}/${objectPath.split('/').map(encodeURIComponent).join('/')}`
  let res
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        ['api'+'key']: CFG.anonKey,
        Authorization: `Bearer ${CFG.key}`,
        'Content-Type': mime,
        'x-upsert': 'true',
        'cache-control': '0',
      },
      body: bytes,
      signal: AbortSignal.timeout(60000),
    })
  } catch (err) {
    fail(`上传失败（网络错误）：${err?.message || err}`, `Storage 地址 ${storageBase()}`)
  }
  const text = await res.text()
  if (!res.ok) {
    let payload = text
    try { payload = JSON.parse(text) } catch { /* 保留文本 */ }
    const message = payload?.message || payload?.error || `HTTP ${res.status}`
    throw Object.assign(new CliError(`Storage HTTP ${res.status}: ${message}`, `bucket=${IMAGE_BUCKET} · ${objectPath}`), {
      status: res.status,
      body: payload,
    })
  }
  return { status: res.status, raw: text }
}

async function storageDelete(objectPath) {
  const url = `${storageBase()}/object/${IMAGE_BUCKET}/${objectPath.split('/').map(encodeURIComponent).join('/')}`
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { ['api'+'key']: CFG.anonKey, Authorization: `Bearer ${CFG.key}` },
    signal: AbortSignal.timeout(20000),
  })
  return { status: res.status, ok: res.ok }
}

/** 上传后立刻用公开地址（不带任何密钥）读回，证明网页真的能显示 */
async function verifyPublicUrl(url, expectedBytes) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) })
  const buf = Buffer.from(await res.arrayBuffer())
  return {
    status: res.status,
    bytes: buf.length,
    content_type: res.headers.get('content-type') || '',
    bytes_match: buf.length === expectedBytes,
  }
}

/* ========================================================================== */
/*                              域 / 标签 / 技巧                                */
/* ========================================================================== */

function slugify(text, fallbackPrefix = 't_') {
  const lowered = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_{2,}/g, '_')
  if (/^[a-z][a-z0-9_]*$/.test(lowered)) return lowered
  // 非 ASCII（中文名）→ 稳定短哈希，与 bash 版一致的思路
  let h = 0
  const s = String(text || '')
  for (let i = 0; i < s.length; i += 1) {
    h = (h * 31 + s.charCodeAt(i)) >>> 0
  }
  return `${fallbackPrefix}${h.toString(16).padStart(8, '0').slice(0, 8)}`
}

async function resolveDomain(opt, { required = true } = {}) {
  let domain = str(opt['--domain']) || str(process.env.SAA_DOMAIN)
  if (!domain) {
    const rows = await get('domains?select=id&is_active=eq.true&order=sort_order.asc&limit=1')
    domain = rows?.[0]?.id || ''
    if (!domain && required) fail('没有任何活跃知识库', '先用 saa domain-add 建一个，或用 --domain 指定')
  }
  if (domain && !/^[a-z][a-z0-9_]*$/.test(domain)) fail(`domain id 不合法（^[a-z][a-z0-9_]*$）：${domain}`)
  return domain
}

async function fetchTags(domain) {
  const rows = (await get(`tags?select=id,label,grp,aliases,sort_order&domain_id=eq.${domain}&order=sort_order.asc,label.asc`)) || []
  const map = new Map(rows.map((r) => [r.id, r]))
  return { rows, map }
}

/** 技巧引用：uuid 直取；否则按名字精确匹配（再退化为模糊匹配，多个候选就报错让用户挑） */
async function resolveTechnique(domain, ref) {
  const value = String(ref || '').trim()
  if (!value) fail('缺少技巧标识（uuid 或技巧名）')
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    const rows = await get(`techniques?select=*&id=eq.${value}&limit=1`)
    if (!rows?.length) fail(`技巧不存在：${value}`, '用 saa techniques <关键词> 查 uuid')
    return rows[0]
  }
  const exact = await get(
    `techniques?select=*&domain_id=eq.${domain}&name=eq.${encodeURIComponent(value)}&limit=5`,
  )
  if (exact?.length === 1) return exact[0]
  const fuzzy = await get(
    `techniques?select=id,name,is_active&domain_id=eq.${domain}&name=ilike.*${encodeURIComponent(value)}*&limit=10`,
  )
  if (fuzzy?.length === 1) {
    const rows = await get(`techniques?select=*&id=eq.${fuzzy[0].id}&limit=1`)
    return rows[0]
  }
  if (fuzzy?.length > 1) {
    fail(
      `技巧名「${value}」匹配到 ${fuzzy.length} 条，请用 uuid`,
      fuzzy.map((t) => `${t.id}  ${t.name}${t.is_active ? '' : '（已归档）'}`).join('\n'),
    )
  }
  fail(`技巧不存在：${value}`, '用 saa techniques <关键词> 查一下')
}

/* ========================================================================== */
/*                          抽签状态（轮转指针，本地）                          */
/* ========================================================================== */

function statePath() {
  if (process.env.SAA_STATE) return process.env.SAA_STATE
  return join(process.env.SAA_STATE_DIR || join(homedir(), '.saa'), 'state.json')
}

function readState() {
  try {
    const p = statePath()
    if (!existsSync(p)) return { version: 1, domains: {} }
    const parsed = JSON.parse(readFileSync(p, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return { version: 1, domains: {} }
    parsed.domains ||= {}
    return parsed
  } catch {
    return { version: 1, domains: {} }
  }
}

function writeState(state) {
  try {
    const p = statePath()
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  } catch (err) {
    warn(`抽签状态未落盘（不影响结果）：${err.message}`)
  }
}

function scenarioState(state, domain, key) {
  state.domains[domain] ||= { scenarios: {} }
  state.domains[domain].scenarios ||= {}
  state.domains[domain].scenarios[key] ||= { offset: 0, last: null }
  return state.domains[domain].scenarios[key]
}

/* ========================================================================== */
/*                                  命令实现                                   */
/* ========================================================================== */

const HELP = `saa ${VERSION} — Skill Arena 竞技场 Agent CLI

用法: saa <命令> [参数]      （加 --help 看某条命令；输出一律 JSON）

知识库
  domains                                    全部知识库（含技巧/对战/标签统计）
  domain-add --name "示例知识库" [--id demo] [--emoji 📁] [--desc ...] [--tag "标签A@维度"]
  domain-edit [--domain X] [--name] [--emoji] [--desc] [--sort N] [--active true|false]
  domain-delete [--domain X] --yes             删除整个知识库（先打清单；归档请用 domain-edit --active false）

标签
  tags [--usage]                             域内标签（--usage 带对战用量）
  tag-add --label "标签A" [--id tag_a] [--grp 维度] [--order N] [--aliases 别名1,别名2]
  tag-edit --id tag_a [--label] [--grp] [--order] [--aliases]
  tag-delete --id tag_a --yes [--force]    删标签（被技巧引用会拦下，--force 才硬删）

技巧
  techniques [关键词] [--tag id] [--all] [--limit N]   查技巧库（默认只看在役）
  tech-get <uuid|名称>                       单条详情（含组合成分与积分）
  tech-add --name "收下巴" [--detail] [--problem] [--source] [--note] [--tag id,id]
  tech-edit <uuid|名称> [--name] [--detail] [--problem] [--source] [--note] [--tag id,id] [--image-url URL]
  tech-archive <uuid|名称> / tech-restore <uuid|名称>
  tech-delete <uuid|名称> --yes              删除（有对战记录会失败，改用 archive）
  part-add <父技巧> <子技巧> [--note ...]      加一条组合成分（tech-get 里的 parts 就能看到）
  part-del <父技巧> <子技巧> --yes            去掉一条组合成分（技巧本身不动）

图片
  image-upload <file> --technique <uuid|名称>        传图到公开桶 → 写 techniques.image_url（网页立即可见）
  image-upload <file> --domain-cover [--domain X]    知识库封面 → domains.image_url
  image-clear --technique <uuid|名称> | --domain-cover
                                             解绑图片并删除桶内对象（--keep-object 只解绑）
  桶 skill-arena：public 读，≤5 MB，只收 webp/jpeg/png/gif；写入用当前 service_role 密钥

对战
  pair [--tag id,id] [--mode high|recent] [--exclude uuid] [--no-state]
                                             抽一对（与网页同一套匹配/轮转/避让）
  vote --a <id> --b <id> --winner a|b --tag id,id [--date YYYY-MM-DD] [--note ...]
                                             记一场对战（积分由数据库自动结算）
  skip --a <id> --b <id> --tag id,id         记一次「比不出 / 都不行」（不写积分，只降权）
  avoid [--tag id,id]                        本场景的避让清单
  avoid-clear --a <id> --b <id> --tag id,id  撤销某对的避让
  battle-delete <uuid> --yes                 删除对战（会触发该场景全量重算）
  battle-result <uuid> --winner a|b --yes    改判（a/b 互换）

统计
  leaderboard [--tag id,id] [--limit N] [--sort rating|win_rate|battles] [--exact]
  stats [--tag id,id]                        各场景对战量
  battles [--technique <id>] [--tag id,id] [--limit N]   战史

运维
  check [--deep] [--write]                   连通性与结构自检（--write 写好-验-删）
  whoami                                     地址/域/密钥来源与角色（不回显密钥）
  handoff <交接码>                            用网页「交给你的 AI」的交接码换出独立 AI 会话（自动续期）
  export [--out file.json]                   全量导出
  import <file.json> --yes                   导入（幂等合并）
  help / --version

配置
  SAA_URL        必填，如 https://<你的项目>.supabase.co
  SAA_KEY        角色密钥；缺省按 cred → ~/.saa/key → ./.saa-key 找
  SAA_ANON_KEY   网关 apikey（可选，缺省按 cred → ~/.saa/anon → 同 SAA_KEY）
  SAA_DOMAIN     默认知识库
  SAA_CLI=bash   强制走 bash 引擎；SAA_STATE 自定义抽签状态文件

自动续期
  网页「交给你的 AI」会用一次性交接码换一条独立会话：saa handoff <交接码> 把
  access token 与 refresh token 写进 ~/.saa/key、~/.saa/refresh（600）。
  只要密钥角色是 authenticated 且存在 ~/.saa/refresh：access token 快过期（60 秒内）
  或请求遇到 401 时，CLI 会自动用 refresh token 换新并写回，无需重新复制。`

async function cmdDomains() {
  const [rows, covers] = await Promise.all([
    get('domain_stats?select=*&order=is_active.desc,sort_order.asc'),
    get('domains?select=id,image_url'),
  ])
  const coverOf = new Map((covers || []).map((d) => [d.id, d.image_url || null]))
  out(
    (rows || []).map((d) => ({
      id: d.domain_id,
      name: d.domain_name,
      emoji: d.emoji,
      description: d.description,
      image_url: coverOf.get(d.domain_id) || null,
      is_active: d.is_active,
      techniques: d.technique_count,
      battles: d.battle_count,
      tags: d.tag_count,
      last_battle_at: d.last_battle_at,
    })),
  )
}

async function cmdDomainAdd(opt) {
  const name = str(opt['--name'])
  if (!name) fail('必填: --name（知识库名称）')
  let id = str(opt['--id']) || slugify(name)
  if (!/^[a-z][a-z0-9_]*$/.test(id)) fail(`domain id 不合法（^[a-z][a-z0-9_]*$）：${id}`, '用 --id 手动指定')
  const body = { id, name, emoji: str(opt['--emoji'], '🏆') }
  if (str(opt['--desc'])) body.description = str(opt['--desc'])
  if (opt['--sort'] !== undefined) body.sort_order = num(opt['--sort'], 100)
  let created
  try {
    created = (await post('domains', body))[0]
  } catch (err) {
    // 建库被拒：按「账号没开通工作区 → 策略缺位」的顺序给可执行诊断，别让用户去猜 42501
    if (err?.code === '42501' || err?.status === 403) {
      throw new CliError(err.message, [
        '建库被权限拦下（42501 / 403）。按顺序排查：',
        '  1) saa whoami：role 必须是 authenticated（账号 token）或 service_role，不能是 anon / publishable；',
        '  2) 账号必须已开通工作区：正常登录后自动开通；历史账号或漏触发器的情况下跑一次',
        '     db/migrations/0019_domain_create_permission.sql（幂等，会补齐工作区并重建 domains 策略）；',
        '  3) 免费套餐上限 3 个库，超额报的是「已达上限」（check_violation），不是本错误。',
      ].join('\n'))
    }
    throw err
  }

  const raw = [...csv(opt['--tags']), ...csv(opt['--tag'])]
  const tags = []
  for (const item of raw) {
    // 支持 "标签@分组" 与 "id:标签@分组"
    let rest = item
    let tagId = ''
    const colon = rest.indexOf(':')
    if (colon > 0) {
      tagId = rest.slice(0, colon)
      rest = rest.slice(colon + 1)
    }
    let label = rest
    let grp = '其他'
    const at = rest.lastIndexOf('@')
    if (at > 0) {
      label = rest.slice(0, at)
      grp = rest.slice(at + 1)
    }
    tags.push({ domain_id: id, id: tagId || slugify(label, 't_'), label, grp })
  }
  if (tags.length) {
    await post('tags', tags)
  }
  out({ created, tags: tags.length ? tags : [] })
}

async function cmdDomainEdit(opt) {
  assertWritable(CFG, 'domain-edit')
  const domain = await resolveDomain(opt)
  const body = {}
  if (str(opt['--name'])) body.name = str(opt['--name'])
  if (str(opt['--emoji'])) body.emoji = str(opt['--emoji'])
  if (opt['--desc'] !== undefined) body.description = str(opt['--desc'])
  if (opt['--sort'] !== undefined) body.sort_order = num(opt['--sort'], 100)
  if (opt['--active'] !== undefined) body.is_active = bool(opt['--active'])
  if (opt['--image-url'] !== undefined) body.image_url = str(opt['--image-url']) || null
  if (!Object.keys(body).length) fail('没有可改的字段', '可用: --name --emoji --desc --sort --active --image-url')
  const rows = await patch(`domains?id=eq.${domain}`, body)
  out({ domain, updated: rows?.[0] || null })
}

async function cmdTags(opt) {
  const domain = await resolveDomain(opt)
  const { rows } = await fetchTags(domain)
  let usage = new Map()
  if (bool(opt['--usage'])) {
    const stats = (await get(`tag_usage_stats?select=id,usage_count&domain_id=eq.${domain}`)) || []
    usage = new Map(stats.map((s) => [s.id, s.usage_count]))
  }
  out({
    domain,
    tags: rows.map((t) => ({
      id: t.id,
      label: t.label,
      grp: t.grp,
      order: t.sort_order,
      aliases: t.aliases || [],
      ...(bool(opt['--usage']) ? { usage: usage.get(t.id) ?? 0 } : {}),
    })),
  })
}

async function cmdTagAdd(opt) {
  assertWritable(CFG, 'tag-add')
  const domain = await resolveDomain(opt)
  const label = str(opt['--label'])
  if (!label) fail('必填: --label')
  const id = str(opt['--id']) || slugify(label, 't_')
  const body = {
    domain_id: domain,
    id,
    label,
    grp: str(opt['--grp'], '其他'),
    sort_order: num(opt['--order'], 100),
  }
  const aliases = csv(opt['--aliases'])
  if (aliases.length) body.aliases = aliases
  const created = (await post('tags', body))[0]
  out(created)
}

async function cmdTagEdit(opt) {
  assertWritable(CFG, 'tag-edit')
  const domain = await resolveDomain(opt)
  const id = str(opt['--id'])
  if (!id) fail('必填: --id（标签 id，不是显示名）', '用 saa tags 查 id')
  const body = {}
  if (str(opt['--label'])) body.label = str(opt['--label'])
  if (str(opt['--grp'])) body.grp = str(opt['--grp'])
  if (opt['--order'] !== undefined) body.sort_order = num(opt['--order'], 100)
  if (opt['--aliases'] !== undefined) body.aliases = csv(opt['--aliases'])
  if (!Object.keys(body).length) fail('没有可改的字段', '可用: --label --grp --order --aliases')
  const rows = await patch(`tags?id=eq.${id}&domain_id=eq.${domain}`, body)
  if (!rows?.length) fail(`标签不存在：${domain}/${id}`)
  out(rows[0])
}

async function cmdTagDelete(opt) {
  assertWritable(CFG, 'tag-delete')
  const domain = await resolveDomain(opt)
  const id = str(opt['--id'])
  if (!id) fail('必填: --id（标签 id）', '用 saa tags --usage 查 id 与用量')
  const rows = await get(`tags?select=id,label,grp&domain_id=eq.${domain}&id=eq.${id}`)
  if (!rows?.length) fail(`标签不存在：${domain}/${id}`)
  const usage = (await get(`tag_usage_stats?select=usage_count&domain_id=eq.${domain}&id=eq.${id}`))?.[0]
  const count = usage?.usage_count ?? 0
  const refs =
    (await get(
      `techniques?select=id,name,is_active&domain_id=eq.${domain}&expected_tags=cs.{${encodeURIComponent(id)}}&limit=50`,
    )) || []
  if (refs.length && !bool(opt['--force'])) {
    fail(
      `标签还被 ${refs.length} 条技巧引用（另有 ${count} 场对战用过），直接删会在这些技巧上留下悬空标签`,
      `先解绑：saa tech-edit <技巧> --tag <要保留的标签 id>\n${refs
        .map((t) => `  ${t.name}${t.is_active ? '' : '（已归档）'}`)
        .join('\n')}\n确实要删再加 --force`,
    )
  }
  if (!bool(opt['--yes'])) {
    out({
      dry_run: true,
      tag: rows[0],
      used_in_battles: count,
      used_in_techniques: refs.length,
      force: bool(opt['--force']),
      tip: count
        ? `${count} 场对战用过它：删掉后这些历史对战仍保留，但场景名里这个标签会显示成 id。确认加 --yes`
        : '确认加 --yes',
    })
    return
  }
  await del(`tags?id=eq.${id}&domain_id=eq.${domain}`)
  out({
    deleted: rows[0],
    used_in_battles: count,
    used_in_techniques: refs.length,
    tip: refs.length
      ? `强制删除：${refs.length} 条技巧的标签里还留着 ${id}，页面会显示成 id，记得去解绑`
      : '历史对战不动（场景键是快照）',
  })
}

async function cmdDomainDelete(opt) {
  assertWritable(CFG, 'domain-delete')
  const domain = await resolveDomain(opt)
  const stats = (await get(`domain_stats?select=*&domain_id=eq.${domain}`))?.[0]
  if (!stats) fail(`知识库不存在：${domain}`)
  const summary = {
    domain,
    name: stats.domain_name,
    techniques: stats.technique_count,
    battles: stats.battle_count,
    tags: stats.tag_count,
  }
  if (!bool(opt['--yes'])) {
    out({
      dry_run: true,
      would_delete: summary,
      tip: '这是删库（不可撤销）。只想下架请用：saa domain-edit --active false；确认删除加 --yes',
    })
    return
  }
  const steps = [
    ['pair_flags', `domain_id=eq.${domain}`],
    ['battles', `domain_id=eq.${domain}`],
    ['techniques', `domain_id=eq.${domain}`],
    ['tags', `domain_id=eq.${domain}`],
  ]
  const deleted = {}
  for (const [table, filter] of steps) {
    const rows = await get(`${table}?select=*&${filter}`)
    deleted[table] = rows?.length ?? 0
    if (rows?.length) await del(`${table}?${filter}`)
  }
  await del(`domains?id=eq.${domain}`)
  const left = await get(`domain_stats?select=domain_id&domain_id=eq.${domain}`)
  if (left?.length) fail(`删除后仍有残留：${domain}`)
  out({ deleted: summary, rows_removed: deleted, verified: '已确认知识库不存在' })
}

async function fetchTechniqueStats(domain) {
  const rows = (await get(`technique_rating_stats?select=*&domain_id=eq.${domain}`)) || []
  return new Map(rows.map((r) => [r.technique_id, r]))
}

async function cmdTechniques(opt, pos) {
  const domain = await resolveDomain(opt)
  const keyword = str(pos[0])
  const limit = num(opt['--limit'], 30)
  const params = new URLSearchParams({
    select: 'id,name,detail,problem,source,note,expected_tags,is_active,image_url,created_at,updated_at',
    domain_id: `eq.${domain}`,
    order: 'is_active.desc,created_at.desc',
    limit: String(limit),
  })
  if (!bool(opt['--all'])) params.set('is_active', 'eq.true')
  const tagFilter = csv(opt['--tag'])
  if (tagFilter.length) params.set('expected_tags', `cs.{${normalizeTagIds(tagFilter).join(',')}}`)
  if (keyword) {
    // 交给 URLSearchParams 统一编码：先 encodeURIComponent 再塞进去会二次编码，
    // 中文关键词会变成字面量 %E6%... 从而一条都搜不到。
    params.set('or', `(name.ilike.*${keyword}*,detail.ilike.*${keyword}*,problem.ilike.*${keyword}*)`)
  }
  const rows = (await get(`techniques?${params}`)) || []
  const [stats, tags] = await Promise.all([fetchTechniqueStats(domain), fetchTags(domain)])
  const labelOf = (ids) =>
    (ids || []).map((id) => tags.map.get(id)?.label || id).join(' · ')
  out({
    domain,
    count: rows.length,
    techniques: rows.map((t) => {
      const s = stats.get(t.id)
      return {
        id: t.id,
        name: t.name,
        detail: t.detail,
        problem: t.problem,
        image_url: t.image_url || null,
        is_active: t.is_active,
        tags: { ids: t.expected_tags, labels: labelOf(t.expected_tags) },
        rating: s?.overall_rating ?? START_RATING,
        battles: s?.battles ?? 0,
        wins: s?.wins ?? 0,
        losses: s?.losses ?? 0,
      }
    }),
  })
}

async function cmdTechGet(opt, pos) {
  const domain = await resolveDomain(opt)
  const t = await resolveTechnique(domain, pos[0])
  const [stats, tags, parts] = await Promise.all([
    fetchTechniqueStats(domain),
    fetchTags(domain),
    get(`technique_parts?select=parent_id,child_id&parent_id=eq.${t.id}`),
  ])
  const s = stats.get(t.id)
  const labelOf = (ids) => (ids || []).map((id) => tags.map.get(id)?.label || id).join(' · ')
  out({
    domain,
    technique: {
      ...t,
      tags: { ids: t.expected_tags, labels: labelOf(t.expected_tags) },
      parts: (parts || []).map((p) => p.child_id),
      rating: s?.overall_rating ?? START_RATING,
      battles: s?.battles ?? 0,
      wins: s?.wins ?? 0,
      losses: s?.losses ?? 0,
      scenarios: s?.scenario_count ?? 0,
    },
  })
}

function techniqueBody(opt) {
  const body = {}
  if (str(opt['--name'])) body.name = str(opt['--name'])
  if (opt['--detail'] !== undefined) body.detail = str(opt['--detail'])
  if (opt['--problem'] !== undefined) body.problem = str(opt['--problem'])
  if (opt['--source'] !== undefined) body.source = str(opt['--source'])
  if (opt['--note'] !== undefined) body.note = str(opt['--note'])
  const tags = csv(opt['--tag'])
  if (opt['--tags'] !== undefined) body.expected_tags = normalizeTagIds(csv(opt['--tags']))
  if (tags.length) body.expected_tags = normalizeTagIds(tags)
  if (opt['--inactive'] !== undefined) body.is_active = !bool(opt['--inactive'])
  if (opt['--active'] !== undefined) body.is_active = bool(opt['--active'])
  if (opt['--image-url'] !== undefined) body.image_url = str(opt['--image-url']) || null
  return body
}

async function cmdTechAdd(opt) {
  assertWritable(CFG, 'tech-add')
  const domain = await resolveDomain(opt)
  const name = str(opt['--name'])
  if (!name) fail('必填: --name（至少给个技巧名）')
  const body = { domain_id: domain, name, ...techniqueBody(opt) }
  body.domain_id = domain
  body.name = name
  if (body.is_active === undefined) body.is_active = true
  const created = (await post('techniques', body))[0]
  const tags = await fetchTags(domain)
  out({
    created,
    tags: {
      ids: created.expected_tags,
      labels: (created.expected_tags || []).map((id) => tags.map.get(id)?.label || id).join(' · '),
    },
  })
}

async function cmdTechEdit(opt, pos) {
  assertWritable(CFG, 'tech-edit')
  const domain = await resolveDomain(opt)
  const t = await resolveTechnique(domain, pos[0])
  const body = techniqueBody(opt)
  if (!Object.keys(body).length) fail('没有可改的字段', '可用: --name --detail --problem --source --note --tag --inactive')
  body.updated_at = new Date().toISOString()
  const rows = await patch(`techniques?id=eq.${t.id}`, body)
  out({ updated: rows?.[0] || null })
}

async function cmdTechArchive(opt, pos, active) {
  assertWritable(CFG, active ? 'tech-restore' : 'tech-archive')
  const domain = await resolveDomain(opt)
  const t = await resolveTechnique(domain, pos[0])
  const rows = await patch(`techniques?id=eq.${t.id}`, {
    is_active: active,
    updated_at: new Date().toISOString(),
  })
  out({ id: t.id, name: t.name, is_active: active, updated: rows?.[0] || null })
}

async function cmdTechDelete(opt, pos) {
  assertWritable(CFG, 'tech-delete')
  const domain = await resolveDomain(opt)
  const t = await resolveTechnique(domain, pos[0])
  if (!bool(opt['--yes'])) fail('删除技巧需要 --yes', `先备份：saa tech-get ${t.id} > tech.json`)
  try {
    await del(`techniques?id=eq.${t.id}`)
  } catch (err) {
    if (err.code === '23503') {
      fail(`「${t.name}」有对战记录，删不掉（数据库 RESTRICT）`, `改用：saa tech-archive ${t.id}`)
    }
    throw err
  }
  out({ deleted: { id: t.id, name: t.name } })
}

async function cmdPartAdd(opt, pos) {
  assertWritable(CFG, 'part-add')
  const domain = await resolveDomain(opt)
  const parent = await resolveTechnique(domain, pos[0])
  const child = await resolveTechnique(domain, pos[1])
  if (parent.id === child.id) fail('组合不能是它自己', '换一条技巧当成分')
  const filter = `domain_id=eq.${domain}&parent_id=eq.${parent.id}&child_id=eq.${child.id}`
  const exists = await get(`technique_parts?select=parent_id,child_id,note&${filter}`)
  if (exists?.length) fail(`组合已存在：${parent.name} → ${child.name}`, '要改备注先 part-del 再 part-add')
  const body = { domain_id: domain, parent_id: parent.id, child_id: child.id }
  if (typeof opt['--note'] === 'string') body.note = opt['--note']
  const created = (await post('technique_parts', body))[0]
  const back = await get(`technique_parts?select=parent_id,child_id,note&${filter}`)
  if (!back?.length) fail('写入后没读到这条组合，请重试')
  out({ created: back[0] || created, combo: `${parent.name} → ${child.name}`, verified: '已确认这条组合在库里' })
}

async function cmdPartDelete(opt, pos) {
  assertWritable(CFG, 'part-del')
  const domain = await resolveDomain(opt)
  const parent = await resolveTechnique(domain, pos[0])
  const child = await resolveTechnique(domain, pos[1])
  const filter = `domain_id=eq.${domain}&parent_id=eq.${parent.id}&child_id=eq.${child.id}`
  const rows = await get(`technique_parts?select=parent_id,child_id,note&${filter}`)
  if (!rows?.length) fail(`组合不存在：${parent.name} → ${child.name}`, '用 saa tech-get 看当前成分')
  if (!bool(opt['--yes'])) {
    out({ dry_run: true, combo: `${parent.name} → ${child.name}`, tip: '确认删除加 --yes（技巧本身不动）' })
    return
  }
  await del(`technique_parts?${filter}`)
  const left = await get(`technique_parts?select=parent_id&${filter}`)
  if (left?.length) fail(`删除后这条组合还在：${parent.name} → ${child.name}`)
  out({ deleted: rows[0], combo: `${parent.name} → ${child.name}`, verified: '已确认组合不存在' })
}

/* -------------------------------------------------------------------------- */
/*                                  图片上云                                   */
/* -------------------------------------------------------------------------- */

/**
 * 上传目标：技巧配图（默认）或知识库封面（--domain-cover）。
 * 两者的桶内路径都固定为「对象 id/cover.<ext>」，重复上传直接覆盖同一张。
 */
async function resolveImageTarget(opt) {
  const techRef = str(opt['--technique'])
  const cover = bool(opt['--domain-cover'])
  if (techRef && cover) fail('--technique 与 --domain-cover 只能选一个')
  if (techRef) {
    const domain = await resolveDomain(opt, { required: false })
    const t = await resolveTechnique(domain, techRef)
    return {
      type: 'technique',
      id: t.id,
      name: t.name,
      table: 'techniques',
      current: t.image_url || null,
      objectPath: `techniques/${t.id}/cover`,
    }
  }
  if (cover) {
    const domain = await resolveDomain(opt)
    const rows = await get(`domains?select=id,name,image_url&id=eq.${domain}`)
    if (!rows?.length) fail(`知识库不存在：${domain}`)
    return {
      type: 'domain',
      id: domain,
      name: rows[0].name,
      table: 'domains',
      current: rows[0].image_url || null,
      objectPath: `domains/${domain}/cover`,
    }
  }
  fail(
    '缺少挂载对象',
    '技巧配图：saa image-upload <file> --technique <uuid|名称>\n知识库封面：saa image-upload <file> --domain-cover [--domain X]',
  )
}

async function cmdImageUpload(opt, pos) {
  assertWritable(CFG, 'image-upload')
  const file = str(opt['--file']) || str(pos[0])
  if (!file) fail('必填: 图片路径', 'saa image-upload ./cover.webp --technique <uuid|名称>')
  if (!existsSync(file) || !statSync(file).isFile()) fail(`文件不存在：${file}`)
  const size = statSync(file).size
  if (!size) fail(`文件是空的：${file}`)
  if (size > IMAGE_MAX_BYTES) {
    fail(`图片 ${size} 字节，超过桶上限 ${IMAGE_MAX_BYTES}（5 MB）`, '先压缩到 5 MB 以内再传')
  }
  const bytes = readFileSync(file)
  const mime = sniffImageMime(bytes)
  if (!mime || !IMAGE_MIME.has(mime)) {
    fail(
      `不支持的图片类型${mime ? `：${mime}` : '（文件头识别不出 JPEG/PNG/WebP/GIF）'}`,
      '桶只收 image/webp · image/jpeg · image/png · image/gif',
    )
  }

  const target = await resolveImageTarget(opt)
  const objectPath = `${target.objectPath}.${MIME_EXT[mime]}`
  const upload = await storageUpload(objectPath, bytes, mime)
  const url = publicObjectUrl(objectPath)
  const verify = await verifyPublicUrl(url, bytes.length)

  const body = { image_url: url }
  if (target.type === 'technique') body.updated_at = new Date().toISOString()
  const rows = await patch(`${target.table}?id=eq.${target.id}`, body)

  out({
    ok: verify.status === 200 && verify.bytes_match,
    target: { type: target.type, id: target.id, name: target.name },
    bucket: IMAGE_BUCKET,
    object_path: objectPath,
    public_url: url,
    bytes: bytes.length,
    mime,
    upload_http: upload.status,
    verify,
    attached: rows?.[0]?.image_url === url,
    replaced: target.current || null,
  })
}

async function cmdImageClear(opt) {
  assertWritable(CFG, 'image-clear')
  const target = await resolveImageTarget(opt)
  const previous = target.current
  let objectPath = null
  if (previous) {
    const marker = `/object/public/${IMAGE_BUCKET}/`
    const at = previous.indexOf(marker)
    if (at >= 0) {
      // 去掉 ?v= 版本号：那是给缓存用的，不属于对象路径
      const raw = previous.slice(at + marker.length).split('?')[0]
      try {
        objectPath = decodeURIComponent(raw)
      } catch {
        objectPath = raw
      }
    }
  }
  const object =
    objectPath && !bool(opt['--keep-object']) ? await storageDelete(objectPath) : null

  const body = { image_url: null }
  if (target.type === 'technique') body.updated_at = new Date().toISOString()
  const rows = await patch(`${target.table}?id=eq.${target.id}`, body)

  out({
    cleared: rows?.[0]?.image_url == null,
    target: { type: target.type, id: target.id, name: target.name },
    previous_url: previous,
    object_path: objectPath,
    object_deleted: object,
  })
}

/* -------------------------------------------------------------------------- */
/*                                   抽签                                      */
/* -------------------------------------------------------------------------- */

async function fetchScenarioBoard(domain, tagIds) {
  const key = scenarioKeyOf(tagIds)
  if (!key) return { key, rows: [], ratingMap: new Map(), ratedIds: new Set() }
  const stats = (await get(
    `scenario_stats?select=scenario_key&domain_id=eq.${domain}&tag_ids=cs.{${normalizeTagIds(tagIds).join(',')}}`,
  )) || []
  const keys = [...new Set([key, ...stats.map((s) => s.scenario_key)])]
  // 场景键里有 +（标签连接的产物）：必须走 URLSearchParams 编码，
  // 手拼字符串会让 PostgREST 把 + 当空格解码，查询静默返回空。
  const params = new URLSearchParams({
    select: '*',
    domain_id: `eq.${domain}`,
    scenario_key: `in.(${keys.map((k) => `"${k}"`).join(',')})`,
  })
  const raw = (await get(`leaderboard?${params}`)) || []
  const rows = mergeLeaderboardRows(raw.map(mapLeaderboardRow))
  return { key, rows, ratingMap: new Map(rows.map((r) => [r.techniqueId, r.rating])), ratedIds: new Set(rows.map((r) => r.techniqueId)) }
}

async function fetchExcludedIds(domain, key) {
  if (!key) return new Set()
  try {
    const rows = (await get(
      `excluded_combos?select=technique_id,scenario_key,techniques!inner(domain_id)&scenario_key=eq.${encodeURIComponent(key)}&techniques.domain_id=eq.${domain}`,
    )) || []
    return new Set(rows.map((r) => r.technique_id))
  } catch (err) {
    if (err.code === '42P01' || err.code === 'PGRST205') return new Set()
    throw err
  }
}

async function fetchPairFlags(domain, key) {
  const params = new URLSearchParams({
    select: 'a_id,b_id,scenario_key,skip_count,last_skip_at',
    domain_id: `eq.${domain}`,
    order: 'skip_count.desc',
  })
  if (key) params.set('scenario_key', `eq.${key}`)
  try {
    return (await get(`pair_flags?${params}`)) || []
  } catch (err) {
    if (err.code === '42P01' || err.code === 'PGRST205') return []
    throw err
  }
}

async function cmdPair(opt) {
  const domain = await resolveDomain(opt)
  const tagIds = normalizeTagIds(csv(opt['--tag']).length ? csv(opt['--tag']) : csv(opt['--tags']))
  const mode = str(opt['--mode'], 'high')
  if (!['high', 'recent'].includes(mode)) fail('--mode 只能是 high | recent')
  if (!tagIds.length) warn('未给 --tag：本对不代表任何场景，积分/避让都不适用。日常请带场景。')

  const [{ rows: tagRows, map: tagsById }, allTech, parts, board] = await Promise.all([
    fetchTags(domain),
    get(`techniques?select=id,name,detail,problem,source,expected_tags,is_active,created_at&domain_id=eq.${domain}&is_active=eq.true`),
    get(`technique_parts?select=parent_id,child_id`),
    fetchScenarioBoard(domain, tagIds),
  ])
  const activePool = allTech || []
  const techniquesById = new Map(activePool.map((t) => [t.id, t]))
  const [excludedIds, flags] = await Promise.all([
    fetchExcludedIds(domain, board.key),
    fetchPairFlags(domain, board.key),
  ])
  const avoidMap = new Map()
  for (const f of flags) {
    if (f.skip_count > 0) avoidMap.set(pairKeyOf(f.a_id, f.b_id), f.skip_count)
  }
  const avoidCount = (aId, bId) => avoidMap.get(pairKeyOf(aId, bId)) ?? 0

  const { pool, poolSource } = buildPool({
    activePool,
    selectedTags: tagIds,
    excludedIds,
    ratedIds: board.ratedIds,
    mode,
    parts: parts || [],
    techniquesById,
  })

  const state = readState()
  const st = board.key ? scenarioState(state, domain, board.key) : { offset: 0, last: null }
  const exclude = str(opt['--exclude'])
  const poolWithoutExclude = exclude ? pool.filter((t) => t.id !== exclude) : pool
  const usable = poolWithoutExclude.length >= 2 ? poolWithoutExclude : pool

  const picked = pickTwo(usable, {
    mode,
    selectedTags: tagIds,
    ratingMap: board.ratingMap,
    offset: bool(opt['--no-state']) ? 0 : st.offset,
    tagsById,
    avoidCount,
    lastPair: bool(opt['--no-state']) ? null : st.last,
  })
  if (!picked) fail('池子不足 2 条，无法抽签', '先 tech-add 或放宽 --tag；本域活跃技巧：' + activePool.length)

  const labelOf = (ids) => (ids || []).map((id) => tagsById.get(id)?.label || id).join(' · ')
  const decorate = (t) => ({
    id: t.id,
    name: t.name,
    detail: t.detail,
    problem: t.problem,
    tags: { ids: t.expected_tags || [], labels: labelOf(t.expected_tags) },
    rating: board.ratingMap.get(t.id) ?? START_RATING,
    battles: board.rows.find((r) => r.techniqueId === t.id)?.battles ?? 0,
    avoid_count: avoidCount(t.id, picked.find((x) => x !== t)?.id ?? ''),
  })

  if (!bool(opt['--no-state']) && board.key) {
    st.offset = (st.offset + 1) % Math.max(1, usable.length - 1)
    st.last = { a: picked[0].id, b: picked[1].id }
    writeState(state)
  }

  out({
    domain,
    scenario: { key: board.key || null, tags: tagIds, labels: labelOf(tagIds) },
    pool: { size: usable.length, source: poolSource, total_active: activePool.length },
    a: decorate(picked[0]),
    b: decorate(picked[1]),
    next: `saa vote --a ${picked[0].id} --b ${picked[1].id} --winner a|b ${board.key ? `--tag ${tagIds.join(',')}` : ''}`.trim(),
    note: 'a/b 只是记录先后，积分对称；不写 --note 时建议补 [agent] 判断理由',
  })
}

/* -------------------------------------------------------------------------- */
/*                                   记分                                      */
/* -------------------------------------------------------------------------- */

async function cmdVote(opt) {
  assertWritable(CFG, 'vote')
  const domain = await resolveDomain(opt)
  const tagIds = normalizeTagIds(csv(opt['--tag']).length ? csv(opt['--tag']) : csv(opt['--tags']))
  const winner = str(opt['--winner'])
  const aRef = opt['--a'] ?? opt['--technique-a']
  const bRef = opt['--b'] ?? opt['--technique-b']
  if (!aRef || !bRef) fail('必填: --a <uuid|名称> --b <uuid|名称>')
  if (!tagIds.length) fail('必填: --tag id,id（场景 = 标签组合，积分按场景结算）')
  if (!['a', 'b'].includes(winner)) fail('--winner 只能是 a 或 b（无平局）')
  if (opt['--context'] !== undefined) {
    warn('--context 已废弃（battles.context 列于 2026-11-26 删除），本次忽略；如需备注用 --note')
  }
  const [a, b] = await Promise.all([
    resolveTechnique(domain, aRef),
    resolveTechnique(domain, bRef),
  ])
  if (a.id === b.id) fail('--a 与 --b 不能是同一条技巧')

  const board = await fetchScenarioBoard(domain, tagIds)
  const entryOf = (id) => board.rows.find((r) => r.techniqueId === id)
  const ea = entryOf(a.id)
  const eb = entryOf(b.id)
  const predicted = eloDelta({
    ratingA: ea?.rating ?? START_RATING,
    battlesA: ea?.battles ?? 0,
    ratingB: eb?.rating ?? START_RATING,
    battlesB: eb?.battles ?? 0,
    result: winner,
  })

  const body = {
    domain_id: domain,
    a_id: a.id,
    b_id: b.id,
    result: winner,
    tag_ids: tagIds,
  }
  if (str(opt['--date'])) body.occurred_on = str(opt['--date'])
  if (str(opt['--note'])) body.note = str(opt['--note'])

  let inserted
  try {
    inserted = await post('battles', body)
  } catch (err) {
    if (err.code === '23503') fail(`对战双方必须属于知识库 ${domain}`, String(err.hint || ''))
    if (err.code === '23514') fail(`场景标签非法：${tagIds.join(',')}（必须属于本域）`, String(err.hint || ''))
    throw err
  }
  const battle = inserted?.[0]
  const key = battle?.scenario_key || scenarioKeyOf(tagIds)
  const ratings = (await get(
    `ratings?select=technique_id,scenario_key,rating,battles,wins,losses&scenario_key=eq.${encodeURIComponent(key)}&technique_id=in.(${a.id},${b.id})`,
  )) || []
  const nameOf = (id) => (id === a.id ? a.name : b.name)
  out({
    domain,
    battle,
    winner: nameOf(winner === 'a' ? a.id : b.id),
    predicted_delta: { a: predicted.deltaA, b: predicted.deltaB },
    latest_ratings: ratings.map((r) => ({ ...r, name: nameOf(r.technique_id) })),
    tip: '积分已由数据库触发器重放；该对的避让计数同时清零（打得出来就不用再避让）',
  })
}

async function cmdSkip(opt) {
  assertWritable(CFG, 'skip')
  const domain = await resolveDomain(opt)
  const tagIds = normalizeTagIds(csv(opt['--tag']).length ? csv(opt['--tag']) : csv(opt['--tags']))
  if (!tagIds.length) fail('必填: --tag id,id')
  const aRef = opt['--a']
  const bRef = opt['--b']
  if (!aRef || !bRef) fail('必填: --a <uuid|名称> --b <uuid|名称>')
  const [a, b] = await Promise.all([resolveTechnique(domain, aRef), resolveTechnique(domain, bRef)])
  if (a.id === b.id) fail('--a 与 --b 不能是同一条技巧')
  const key = scenarioKeyOf(tagIds)
  const count = await http('POST', 'rpc/arena_bump_pair_flag', {
    body: { p_a: a.id, p_b: b.id, p_scenario_key: key },
  })
  const n = Number(count) || 1
  out({
    domain,
    scenario: key,
    a: { id: a.id, name: a.name },
    b: { id: b.id, name: b.name },
    skip_count: n,
    skip_probability: `${Math.round((n / (n + 1)) * 100)}%`,
    tip: '只降权不封杀：下次抽到这一对的概率 = 1/(1+N)；不写对战、不动积分',
  })
}

async function cmdAvoid(opt) {
  const domain = await resolveDomain(opt)
  const tagIds = normalizeTagIds(csv(opt['--tag']).length ? csv(opt['--tag']) : csv(opt['--tags']))
  const key = tagIds.length ? scenarioKeyOf(tagIds) : ''
  const flags = await fetchPairFlags(domain, key)
  const techs = (await get(`techniques?select=id,name&domain_id=eq.${domain}`)) || []
  const nameOf = new Map(techs.map((t) => [t.id, t.name]))
  out({
    domain,
    scenario: key || '（全部场景）',
    items: flags.map((f) => ({
      a: { id: f.a_id, name: nameOf.get(f.a_id) || '（已删）' },
      b: { id: f.b_id, name: nameOf.get(f.b_id) || '（已删）' },
      scenario: f.scenario_key,
      skip_count: f.skip_count,
      skip_probability: `${Math.round((f.skip_count / (f.skip_count + 1)) * 100)}%`,
      last_skip_at: f.last_skip_at,
    })),
    tip: '撤销某一对：saa avoid-clear --a <id> --b <id> --tag <本场景标签>',
  })
}

async function cmdAvoidClear(opt) {
  assertWritable(CFG, 'avoid-clear')
  const domain = await resolveDomain(opt)
  const tagIds = normalizeTagIds(csv(opt['--tag']).length ? csv(opt['--tag']) : csv(opt['--tags']))
  if (!tagIds.length) fail('必填: --tag id,id')
  const [a, b] = await Promise.all([
    resolveTechnique(domain, opt['--a']),
    resolveTechnique(domain, opt['--b']),
  ])
  const lo = a.id < b.id ? a.id : b.id
  const hi = a.id < b.id ? b.id : a.id
  const key = scenarioKeyOf(tagIds)
  await del(
    `pair_flags?a_id=eq.${lo}&b_id=eq.${hi}&scenario_key=eq.${encodeURIComponent(key)}&domain_id=eq.${domain}`,
  )
  out({ domain, scenario: key, cleared: { a: a.name, b: b.name }, tip: '这一对恢复等概率抽取' })
}

/* -------------------------------------------------------------------------- */
/*                                   统计                                      */
/* -------------------------------------------------------------------------- */

async function cmdLeaderboard(opt) {
  const domain = await resolveDomain(opt)
  const tagIds = normalizeTagIds(csv(opt['--tag']).length ? csv(opt['--tag']) : csv(opt['--tags']))
  const limit = num(opt['--limit'], 20)
  const sortBy = str(opt['--sort'], 'rating')
  if (!['rating', 'win_rate', 'battles'].includes(sortBy)) fail('--sort 只能是 rating | win_rate | battles')

  if (!tagIds.length) {
    const rows = (await get(
      `technique_rating_stats?select=*&domain_id=eq.${domain}&order=overall_rating.desc&limit=${limit}`,
    )) || []
    out({
      domain,
      scope: '整个知识库（跨场景场次加权）',
      leaderboard: rows.map((r, i) => ({
        rank: i + 1,
        technique_id: r.technique_id,
        technique_name: r.technique_name,
        is_active: r.technique_is_active,
        rating: r.overall_rating,
        battles: r.battles,
        wins: r.wins,
        losses: r.losses,
        win_rate: r.win_rate,
      })),
    })
    return
  }

  const key = scenarioKeyOf(tagIds)
  const tags = await fetchTags(domain)
  const labelOf = (k) => String(k).split('+').map((id) => tags.map.get(id)?.label || id).join(' · ')
  const exactOnly = bool(opt['--exact'])
  let board
  if (exactOnly) {
    const raw = (await get(
      `leaderboard?select=*&domain_id=eq.${domain}&scenario_key=eq.${encodeURIComponent(key)}`,
    )) || []
    board = sortLeaderboard(raw.map(mapLeaderboardRow), sortBy)
  } else {
    const b = await fetchScenarioBoard(domain, tagIds)
    board = sortLeaderboard(b.rows, sortBy)
  }
  const normalized = (board || []).slice(0, limit).map((r) => ({
    rank: r.rank,
    technique_id: r.techniqueId,
    technique_name: r.techniqueName,
    is_active: r.techniqueIsActive,
    rating: r.rating,
    battles: r.battles,
    wins: r.wins,
    losses: r.losses,
    win_rate: Number((r.winRate ?? 0).toFixed(4)),
    last_battle_at: r.lastBattleAt,
  }))
  out({
    domain,
    scenario: { key, tags: tagIds, labels: labelOf(key) },
    scope: exactOnly ? '精确场景' : '包含更细场景（场次加权合并）',
    leaderboard: normalized,
  })
  if (!normalized.length) warn(`该场景还没有对战记录：saa pair --tag ${tagIds.join(',')} 抽一对开打`)
}

async function cmdStats(opt) {
  const domain = await resolveDomain(opt)
  const tagIds = normalizeTagIds(csv(opt['--tag']).length ? csv(opt['--tag']) : csv(opt['--tags']))
  const rows = (await get(
    `scenario_stats?select=*&domain_id=eq.${domain}&order=last_battle_on.desc.nullslast,battles.desc`,
  )) || []
  const tags = await fetchTags(domain)
  const labelOf = (k) => String(k).split('+').map((id) => tags.map.get(id)?.label || id).join(' · ')
  let scoped = rows
  if (tagIds.length) {
    const wanted = normalizeTagIds(tagIds)
    scoped = rows.filter((r) => wanted.every((t) => (r.tag_ids || []).includes(t)))
  }
  out({
    domain,
    total_battles: rows.reduce((n, r) => n + r.battles, 0),
    scenarios: scoped.map((r) => ({
      scenario_key: r.scenario_key,
      labels: labelOf(r.scenario_key),
      tag_ids: r.tag_ids,
      battles: r.battles,
      techniques: r.technique_count,
      last_battle_on: r.last_battle_on,
    })),
  })
}

async function cmdBattles(opt) {
  const domain = await resolveDomain(opt)
  const limit = num(opt['--limit'], 20)
  const tech = str(opt['--technique'])
  const tagIds = normalizeTagIds(csv(opt['--tag']).length ? csv(opt['--tag']) : csv(opt['--tags']))
  const params = new URLSearchParams({
    select: '*,a:a_id(id,name),b:b_id(id,name)',
    domain_id: `eq.${domain}`,
    order: 'occurred_on.desc,created_at.desc',
    limit: String(limit),
  })
  const techId = tech ? (await resolveTechnique(domain, tech)).id : ''
  if (techId) params.set('or', `(a_id.eq.${techId},b_id.eq.${techId})`)
  if (tagIds.length) params.set('scenario_key', `eq.${scenarioKeyOf(tagIds)}`)
  const rows = (await get(`battles?${params}`)) || []
  out({ domain, count: rows.length, battles: rows })
}

async function cmdBattleDelete(opt, pos) {
  assertWritable(CFG, 'battle-delete')
  const domain = await resolveDomain(opt)
  const id = str(pos[0])
  if (!id) fail('必填: <battle uuid>', '用 saa battles 查 uuid')
  const rows = await get(`battles?select=*,a:a_id(id,name),b:b_id(id,name)&id=eq.${id}`)
  if (!rows?.length) fail(`对战不存在：${id}`)
  const row = rows[0]
  if (row.domain_id !== domain) fail(`该对战属于 ${row.domain_id}，不是 ${domain}`)
  if (!bool(opt['--yes'])) {
    out({ dry_run: true, would_delete: row, tip: '确认无误后加 --yes 执行（会触发该场景积分全量重算）' })
    return
  }
  await del(`battles?id=eq.${id}`)
  out({ deleted: row, tip: '该「域 × 场景」积分已由触发器重放' })
}

async function cmdBattleResult(opt, pos) {
  assertWritable(CFG, 'battle-result')
  const domain = await resolveDomain(opt)
  const id = str(pos[0])
  const winner = str(opt['--winner'])
  if (!id) fail('必填: <battle uuid>')
  if (!['a', 'b'].includes(winner)) fail('--winner 只能是 a 或 b')
  const rows = await get(`battles?select=*&id=eq.${id}`)
  if (!rows?.length) fail(`对战不存在：${id}`)
  const row = rows[0]
  if (row.domain_id !== domain) fail(`该对战属于 ${row.domain_id}，不是 ${domain}`)
  if (row.result === winner) {
    out({ unchanged: row, tip: '本来就是该方获胜' })
    return
  }
  if (!bool(opt['--yes'])) {
    out({ dry_run: true, before: row, would_set_result: winner, tip: '确认后加 --yes' })
    return
  }
  const updated = await patch(`battles?id=eq.${id}`, { result: winner })
  out({ before: row, after: updated?.[0] || null, tip: '积分已由触发器重算' })
}

/* -------------------------------------------------------------------------- */
/*                                 导出 / 导入                                 */
/* -------------------------------------------------------------------------- */

const EXPORT_TABLES = [
  'domains',
  'tags',
  'techniques',
  'technique_parts',
  'battles',
  'excluded_combos',
  'pair_flags',
]

async function fetchAll(table, order, size = 1000) {
  const rows = []
  for (let offset = 0; ; offset += size) {
    const page = (await get(`${table}?select=*&order=${order}&limit=${size}&offset=${offset}`)) || []
    rows.push(...page)
    if (page.length < size) break
    if (offset > 500000) break
  }
  return rows
}

async function cmdExport(opt) {
  const data = { format: 'skillarena', version: 4, exportedAt: new Date().toISOString() }
  for (const [i, table] of EXPORT_TABLES.entries()) {
    const order = table === 'technique_parts' ? 'parent_id,child_id' : table === 'excluded_combos' ? 'created_at' : table === 'pair_flags' ? 'last_skip_at' : 'id'
    data[table] = await fetchAll(table, order)
    void i
  }
  const file = str(opt['--out'])
  if (file) {
    writeFileSync(resolve(process.cwd(), file), `${JSON.stringify(data, null, 2)}\n`)
    out({
      written: resolve(process.cwd(), file),
      counts: Object.fromEntries(EXPORT_TABLES.map((t) => [t, data[t].length])),
    })
  } else {
    out(data)
  }
}

async function cmdImport(opt, pos) {
  assertWritable(CFG, 'import')
  const file = str(pos[0])
  if (!file) fail('必填: <file.json>')
  if (!bool(opt['--yes'])) fail('导入会写入线上库，需要 --yes')
  const payload = JSON.parse(readFileSync(resolve(process.cwd(), file), 'utf8'))
  const steps = [
    ['domains', 'id'],
    ['tags', 'id'],
    ['techniques', 'id'],
    ['technique_parts', 'parent_id,child_id'],
    ['battles', 'id'],
    ['excluded_combos', 'technique_id,scenario_key'],
    ['pair_flags', 'domain_id,a_id,b_id,scenario_key'],
  ]
  const counts = {}
  for (const [table, onConflict] of steps) {
    const rows = payload[table]
    if (!rows?.length) {
      counts[table] = 0
      continue
    }
    await post(`${table}?on_conflict=${onConflict}`, rows, 'return=minimal,resolution=merge-duplicates')
    counts[table] = rows.length
  }
  out({ imported: counts, tip: '评分由触发器按 battles 重放，无需单独导入 ratings' })
}

/* -------------------------------------------------------------------------- */
/*                                自检 / 身份                                  */
/* -------------------------------------------------------------------------- */

async function probe(name, fn) {
  const started = Date.now()
  try {
    const detail = await fn()
    return { check: name, ok: true, ms: Date.now() - started, detail }
  } catch (err) {
    return {
      check: name,
      ok: false,
      ms: Date.now() - started,
      error: err.message,
      code: err.code,
      hint: err.hint,
    }
  }
}

async function cmdCheck(opt) {
  const domain = await resolveDomain(opt, { required: false })
  const checks = []
  checks.push(
    await probe('连接 / 视图 domain_stats', async () => {
      const rows = await get('domain_stats?select=domain_id&limit=1')
      return { rows: rows?.length ?? 0 }
    }),
  )
  checks.push(
    await probe('标签 tags', async () => {
      const rows = await get(`tags?select=id&domain_id=eq.${domain || 'demo'}&limit=1`)
      return { rows: rows?.length ?? 0 }
    }),
  )
  checks.push(
    await probe('技巧 techniques', async () => {
      const rows = await get(`techniques?select=id,image_url&domain_id=eq.${domain || 'demo'}&limit=1`)
      return { rows: rows?.length ?? 0 }
    }),
  )
  checks.push(
    await probe('排行榜 leaderboard', async () => {
      const rows = await get('leaderboard?select=technique_id,rating&limit=1')
      return { rows: rows?.length ?? 0 }
    }),
  )
  checks.push(
    await probe('对战 battles', async () => {
      const rows = await get(`battles?select=id&domain_id=eq.${domain || 'demo'}&limit=1`)
      return { rows: rows?.length ?? 0 }
    }),
  )
  checks.push(
    await probe('避让 pair_flags', async () => {
      const rows = await get('pair_flags?select=a_id&limit=1')
      return { rows: rows?.length ?? 0 }
    }),
  )
  checks.push(
    await probe('历史排除 excluded_combos', async () => {
      const rows = await get('excluded_combos?select=technique_id&limit=1')
      return { rows: rows?.length ?? 0 }
    }),
  )
  checks.push(
    await probe('RPC arena_bump_pair_flag（空参探针，不写数据）', async () => {
      try {
        await http('POST', 'rpc/arena_bump_pair_flag', {
          body: { p_a: null, p_b: null, p_scenario_key: '' },
        })
        return { reachable: true, wrote: true }
      } catch (err) {
        if (err.code === '23514') return { reachable: true, guarded: true }
        throw err
      }
    }),
  )
  checks.push(
    await probe('组合技 technique_parts', async () => {
      const rows = await get('technique_parts?select=parent_id&limit=1')
      return { rows: rows?.length ?? 0 }
    }),
  )

  if (bool(opt['--deep'])) {
    checks.push(
      await probe('抽签引擎（真实取池 + 打分，不落库）', async () => {
        const d = domain || (await get('domains?select=id&is_active=eq.true&limit=1'))?.[0]?.id
        if (!d) return { skipped: '无活跃知识库' }
        const { rows: tagRows } = await fetchTags(d)
        if (!tagRows.length) return { skipped: '该域没有标签' }
        const tags = tagRows.slice(0, 2).map((t) => t.id)
        const board = await fetchScenarioBoard(d, tags)
        const allTech = (await get(`techniques?select=id,name,expected_tags,created_at,is_active&domain_id=eq.${d}&is_active=eq.true`)) || []
        const tagsById = new Map(tagRows.map((t) => [t.id, t]))
        const { pool } = buildPool({
          activePool: allTech,
          selectedTags: tags,
          excludedIds: new Set(),
          ratedIds: board.ratedIds,
          parts: [],
          techniquesById: new Map(allTech.map((t) => [t.id, t])),
        })
        const picked = pickTwo(pool, {
          selectedTags: tags,
          ratingMap: board.ratingMap,
          tagsById,
          random: () => 0.5,
        })
        return { scenario: board.key, pool: pool.length, sample: picked ? [picked[0].name, picked[1].name] : null }
      }),
    )
  }
  if (bool(opt['--write'])) {
    checks.push(await probe('写入闭环（临时域：建域→标签→技巧→对战→避让→清理）', () => selftestCycle()))
  }

  const ok = checks.every((c) => c.ok)
  out({
    ok,
    version: VERSION,
    engine: 'node',
    url: CFG.base,
    domain: domain || '(未指定)',
    key: {
      source: CFG.keySource,
      role: CFG.role,
      apikey_source: CFG.anonSource || 'same-as-key',
      scope: ['service_role', 'secret-key'].includes(CFG.role)
        ? 'instance-admin：绕过所有租户隔离，只在自己一个人的实例上用；共享实例勿分发'
        : 'user：受 RLS 限制，只能读写自己工作区的数据',
    },
    checks,
    ...(ok ? {} : { hint: '先看失败项：权限/表缺失是配置问题，网络错误是地址/代理问题' }),
  })
  if (!ok) process.exitCode = 1
}

async function cmdWhoami() {
  out({
    version: VERSION,
    engine: `node ${process.versions.node}`,
    url: CFG.base,
    key: {
      source: CFG.keySource,
      role: CFG.role,
      apikey_source: CFG.anonSource || 'same-as-key',
      scope: ['service_role', 'secret-key'].includes(CFG.role)
        ? 'instance-admin：绕过所有租户隔离，只在自己一个人的实例上用；共享实例勿分发'
        : 'user：受 RLS 限制，只能读写自己工作区的数据',
      auto_refresh: canAutoRefresh(),
    },
    domain: str(process.env.SAA_DOMAIN) || '(未指定，按命令取第一个活跃域)',
    state_file: statePath(),
    writable: ['service_role', 'secret-key', 'authenticated'].includes(CFG.role),
    cred_bin: existsSync(process.env.SAA_CRED_BIN || join(homedir(), '.local', 'bin', 'cred')) ? 'available' : 'missing',
  })
}

/**
 * saa handoff <交接码>：把网页给的一次性交接码换成一条独立 AI 会话。
 * 不走 loadConfig（此时还没有 key），只需要项目地址 + 网关 apikey。
 */
async function cmdHandoff(pos, opt) {
  const tokenHash = String(pos[0] || opt['--token'] || opt['--token-hash'] || '').trim()
  if (!tokenHash) fail('缺少交接码', '用法：saa handoff <交接码>（网页「交给你的 AI」的复制内容里有）')
  const project = resolveProjectUrl()
  const anon = resolveAnonKey()
  if (!anon.key) {
    fail(
      '缺少网关 key（apikey）',
      '请确认网页复制内容里的 ~/.saa/anon 已写入，或 export SAA_ANON_KEY=<publishable key>',
    )
  }
  let res
  try {
    res = await fetch(`${project}/auth/v1/verify`, {
      method: 'POST',
      headers: { apikey: anon.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'magiclink', token_hash: tokenHash }),
      signal: AbortSignal.timeout(20000),
    })
  } catch (err) {
    fail(`兑换交接码失败：网络错误 ${err?.message || err}`, `请求地址 ${project}`)
  }
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.access_token || !data?.refresh_token) {
    const reason = data?.msg || data?.error_description || data?.message || data?.error || `HTTP ${res.status}`
    fail(
      `交接码兑换失败：${reason}`,
      '交接码只能用一次且有有效期；请重新点网页上的「交给你的 AI」复制一份新的',
    )
  }
  writeSecretFile(join(SAA_DIR, 'url'), project)
  writeSecretFile(ANON_FILE, anon.key)
  writeSecretFile(join(SAA_DIR, 'key'), data.access_token)
  writeSecretFile(REFRESH_FILE, data.refresh_token)
  out({
    ok: true,
    role: roleOf(data.access_token),
    expires_in: Number(data.expires_in) || 3600,
    auto_refresh: true,
    saved: ['~/.saa/url', '~/.saa/anon', '~/.saa/key', '~/.saa/refresh'],
    tip: '已保存独立 AI 会话；access token 快过期或遇 401 会自动续期，不用再回网页复制',
  })
}

/** 写好-验-删：在 zz 临时域里跑完整写路径，结束后按依赖顺序清理 */
async function selftestCycle() {
  const stamp = Date.now().toString(36)
  const domain = `zzcli${stamp}`
  const steps = []
  const step = (name, detail) => steps.push({ step: name, ok: true, ...detail })
  let created = null
  try {
    await post('domains', { id: domain, name: `CLI 自检 ${stamp}`, emoji: '🧪' })
    created = domain
    step('建临时知识库', { domain })

    await post('tags', [
      { domain_id: domain, id: 'alpha', label: '甲面', grp: '自检维度', sort_order: 1 },
      { domain_id: domain, id: 'beta', label: '乙面', grp: '自检维度', sort_order: 2 },
    ])
    step('建标签', { tags: ['alpha', 'beta'] })

    const t1 = (await post('techniques', {
      domain_id: domain,
      name: '自检技巧一',
      detail: 'CLI 写入闭环验证用，稍后删除',
      expected_tags: ['alpha', 'beta'],
    }))[0]
    const t2 = (await post('techniques', {
      domain_id: domain,
      name: '自检技巧二',
      detail: 'CLI 写入闭环验证用，稍后删除',
      expected_tags: ['alpha'],
    }))[0]
    step('建技巧', { ids: [t1.id, t2.id] })

    const tags = await fetchTags(domain)
    const tagsById = new Map(tags.rows.map((t) => [t.id, t]))
    const allTech = await get(`techniques?select=*&domain_id=eq.${domain}`)
    const { pool } = buildPool({
      activePool: allTech,
      selectedTags: ['alpha', 'beta'],
      excludedIds: new Set(),
      ratedIds: new Set(),
      parts: [],
      techniquesById: new Map(allTech.map((t) => [t.id, t])),
    })
    const picked = pickTwo(pool, { selectedTags: ['alpha', 'beta'], tagsById, random: () => 0.5 })
    step('抽签取池', { pool: pool.length, pair: picked?.map((p) => p.name) || null })

    const battle = (await post('battles', {
      domain_id: domain,
      a_id: t1.id,
      b_id: t2.id,
      result: 'a',
      tag_ids: ['alpha', 'beta'],
      note: '[agent] CLI 自检',
    }))[0]
    const ratings = await get(
      `ratings?select=technique_id,rating,battles&scenario_key=eq.${encodeURIComponent(battle.scenario_key)}&technique_id=in.(${t1.id},${t2.id})`,
    )
    const r1 = ratings.find((r) => r.technique_id === t1.id)
    const r2 = ratings.find((r) => r.technique_id === t2.id)
    if (!r1 || !r2) throw new CliError('写入对战但积分未生成 —— 触发器未生效？')
    if (!(r1.rating > 1500 && r2.rating < 1500)) {
      throw new CliError(`积分结算异常：胜 ${r1.rating} / 负 ${r2.rating}`)
    }
    step('记分并校验 Elo 结算', { scenario: battle.scenario_key, winner: r1.rating, loser: r2.rating })

    const count = await http('POST', 'rpc/arena_bump_pair_flag', {
      body: { p_a: t1.id, p_b: t2.id, p_scenario_key: battle.scenario_key },
    })
    if (Number(count) !== 1) throw new CliError(`避让计数异常：${count}`)
    step('记「比不出」并校验避让计数', { skip_count: Number(count) })

    const board = await fetchScenarioBoard(domain, ['alpha', 'beta'])
    if (board.rows.length !== 2) throw new CliError(`排行榜行数异常：${board.rows.length}`)
    step('读回排行榜', { rows: board.rows.length })
  } finally {
    if (created) {
      const cleanup = [
        ['pair_flags', `domain_id=eq.${domain}`],
        ['battles', `domain_id=eq.${domain}`],
        ['technique_parts', null],
        ['techniques', `domain_id=eq.${domain}`],
        ['tags', `domain_id=eq.${domain}`],
        ['excluded_combos', null],
      ]
      for (const [table, filter] of cleanup) {
        if (!filter) continue
        try {
          await del(`${table}?${filter}`)
        } catch (err) {
          warn(`清理 ${table} 失败（继续）：${err.message}`)
        }
      }
      try {
        await del(`domains?id=eq.${domain}`)
        const left = await get(`domain_stats?select=domain_id&domain_id=eq.${domain}`)
        if (left?.length) throw new CliError('临时域残留')
        step('清理临时域', { domain, removed: true })
      } catch (err) {
        warn(`清理临时域失败：${err.message}`)
        steps.push({ step: '清理临时域', ok: false, error: err.message })
      }
    }
  }
  return { steps }
}

/* ========================================================================== */
/*                                   入口                                      */
/* ========================================================================== */

async function main() {
  const argv = process.argv.slice(2)
  const { pos, opt } = parse(argv)
  const command = pos.shift() || (argv.includes('--version') ? 'version' : 'help')

  if (command === 'help' || opt['--help'] === true) {
    if (command === 'help' || pos.length === 0) {
      process.stdout.write(`${HELP}\n`)
      return
    }
  }
  if (command === 'version' || command === '--version') {
    out({ version: VERSION, engine: `node ${process.versions.node}` })
    return
  }

  if (command === 'help') {
    process.stdout.write(`${HELP}\n`)
    return
  }
  if (command === 'handoff') return cmdHandoff(pos, opt)

  CFG = loadConfig({ requireKey: true })
  await refreshTokens()
  if (WRITE_COMMANDS.has(command)) assertWritable(CFG, command)

  switch (command) {
    case 'domains':
      return cmdDomains()
    case 'domain-add':
      return cmdDomainAdd(opt)
    case 'domain-edit':
      return cmdDomainEdit(opt)
    case 'domain-delete':
      return cmdDomainDelete(opt)
    case 'tags':
      return cmdTags(opt)
    case 'tag-add':
      return cmdTagAdd(opt)
    case 'tag-edit':
      return cmdTagEdit(opt)
    case 'tag-delete':
      return cmdTagDelete(opt)
    case 'techniques':
      return cmdTechniques(opt, pos)
    case 'tech-get':
      return cmdTechGet(opt, pos)
    case 'tech-add':
      return cmdTechAdd(opt)
    case 'tech-edit':
      return cmdTechEdit(opt, pos)
    case 'tech-archive':
      return cmdTechArchive(opt, pos, false)
    case 'tech-restore':
      return cmdTechArchive(opt, pos, true)
    case 'tech-delete':
      return cmdTechDelete(opt, pos)
    case 'part-add':
      return cmdPartAdd(opt, pos)
    case 'part-del':
      return cmdPartDelete(opt, pos)
    case 'image-upload':
      return cmdImageUpload(opt, pos)
    case 'image-clear':
      return cmdImageClear(opt)
    case 'pair':
      return cmdPair(opt)
    case 'vote':
      return cmdVote(opt)
    case 'skip':
      return cmdSkip(opt)
    case 'avoid':
      return cmdAvoid(opt)
    case 'avoid-clear':
      return cmdAvoidClear(opt)
    case 'leaderboard':
      return cmdLeaderboard(opt)
    case 'stats':
      return cmdStats(opt)
    case 'battles':
      return cmdBattles(opt)
    case 'battle-delete':
      return cmdBattleDelete(opt, pos)
    case 'battle-result':
      return cmdBattleResult(opt, pos)
    case 'export':
      return cmdExport(opt)
    case 'import':
      return cmdImport(opt, pos)
    case 'check':
      return cmdCheck(opt)
    case 'whoami':
      return cmdWhoami()
    default:
      fail(
        `未知命令：${command}`,
        'saa help 看全部命令；无 Node 环境可用 saa --bash <命令>（或 SAA_CLI=bash）',
      )
  }
}

main().catch((err) => {
  const payload = { ok: false, error: err?.message || String(err) }
  if (err?.hint) payload.hint = err.hint
  if (err?.status) payload.status = err.status
  if (err?.code) payload.code = err.code
  process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`)
  process.exit(2)
})
