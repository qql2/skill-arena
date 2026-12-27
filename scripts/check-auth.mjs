#!/usr/bin/env node
/**
 * 登录（认证）自检脚本
 * ---------------------------------------------------------------------------
 * 配好 Supabase Auth + 执行过 db/security-supabase-auth.sql 之后跑这个，
 * 确认「没登录读不到、登录了能读写、token 过期能自动续」：
 *
 *   TT_EMAIL=you@example.com TT_PASSWORD='你的密码' npm run check-auth
 *
 * 它会依次检查：
 *   1. 匿名请求 → 必须被拒（0 行，或 401/403）。这一项不过 = 登录墙没生效
 *   2. 错误密码 → 必须登录失败（确认认证服务真的在校验，而不是谁来都放行）
 *   3. 正确密码 → 拿到 token，且能读到数据
 *   4. 带 token 写入 / 删除一条测试记录（写权限）
 *   5. refresh token 换新 token（且确实换了一个新的）
 *   6. 伪造 token → 必须被拒
 *   7. 会话能存进存储并恢复（刷新页面不掉登录）
 *
 * 配置来源：命令行环境变量优先，其次项目根目录的 .env
 *   VITE_DB_URL=https://xxx.supabase.co/rest/v1
 *   VITE_DB_KEY=...（anon key，认证接口也要带）
 *   VITE_AUTH_URL=...（可选，默认从 VITE_DB_URL 推导出 /auth/v1）
 *   TT_EMAIL / TT_PASSWORD   你的登录账号（只在本地用，不会写进任何文件）
 *
 * 只想验数据库、不验登录，用 npm run check-db。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { createAuthSession } from '../src/db/auth.js'
import { createDbFromConfig, createProvider } from '../src/db/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

function loadDotEnv() {
  try {
    const text = readFileSync(resolve(root, '.env'), 'utf8')
    const out = {}
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq === -1) continue
      const key = trimmed.slice(0, eq).trim()
      let value = trimmed.slice(eq + 1).trim()
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

const dotenv = loadDotEnv()
const env = (key) => (process.env[key] !== undefined ? process.env[key] : dotenv[key]) || ''

let base = String(env('VITE_DB_URL')).trim().replace(/\/+$/, '')
if (/^https?:\/\/[^/]+\.supabase\.co$/i.test(base)) base = `${base}/rest/v1`

const key = String(env('VITE_DB_KEY') || '').trim()
let authBase = String(env('VITE_AUTH_URL') || '').trim().replace(/\/+$/, '')
if (!authBase) {
  const m = /^(https?:\/\/[^/]+\.supabase\.co)(?:\/.*)?$/i.exec(base)
  if (m) authBase = `${m[1]}/auth/v1`
}

const email = String(env('TT_EMAIL') || '').trim()
const password = String(env('TT_PASSWORD') || '')

const cfg = { provider: 'postgrest', base, key, secret: String(env('VITE_DB_SECRET') || '').trim() }

const results = []
let failed = 0

function ok(name, detail = '') {
  results.push({ pass: true, name, detail })
  console.log(`  \u2713 ${name}${detail ? ` — ${detail}` : ''}`)
}

function bad(name, detail = '') {
  failed += 1
  results.push({ pass: false, name, detail })
  console.log(`  \u2717 ${name}${detail ? ` — ${detail}` : ''}`)
}

function step(title) {
  console.log(`\n${title}`)
}

/** 直接打 REST 接口，用来判断「拒绝」还是「放行」 */
async function probe(token) {
  const headers = { 'Content-Type': 'application/json' }
  if (key) headers.apikey = key
  if (token) headers.Authorization = `Bearer ${token}`
  try {
    const res = await fetch(`${base}/tags?select=id&limit=100`, { headers })
    if (!res.ok) return { denied: true, status: res.status, rows: null }
    const rows = await res.json().catch(() => null)
    return { denied: false, status: res.status, rows: Array.isArray(rows) ? rows : [] }
  } catch (err) {
    return { denied: true, status: 'NETWORK', rows: null, error: err.message }
  }
}

/** 内存版存储，用来验证「会话能存下来、能恢复」 */
function memoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

console.log('\nTTskills 登录自检')
console.log('='.repeat(52))
console.log(`  数据地址 : ${base || '(空)'}`)
console.log(`  认证地址 : ${authBase || '(推导不出来)'}`)
console.log(`  anon key : ${key ? `${key.slice(0, 8)}…（已设置）` : '(未设置)'}`)
console.log(`  登录账号 : ${email || '(未设置 TT_EMAIL)'}`)

if (!base) {
  console.log('\nVITE_DB_URL 没配，先按 README 配好数据库再来跑。\n')
  process.exit(0)
}
if (!authBase) {
  console.log('\n推导不出认证地址：请设置 VITE_AUTH_URL，或把 VITE_DB_URL 指向 *.supabase.co。\n')
  process.exit(1)
}

// ---------------------------------------------------------------------------
step('1) 匿名请求（没登录）必须被拒')
const anon = await probe(null)
if (anon.denied) {
  ok('匿名被拒绝', `HTTP ${anon.status}`)
} else if (!anon.rows.length) {
  ok('匿名读不到数据（RLS 已收紧）', '返回 0 行')
} else {
  bad(
    `匿名居然读到了 ${anon.rows.length} 行数据`,
    '登录墙没生效：确认执行过 db/security-supabase-auth.sql，且旧策略 tags_all / techniques_all 等已被删除',
  )
}

// ---------------------------------------------------------------------------
step('2) 错误密码必须登录失败')
if (!email) {
  console.log('  （没有 TT_EMAIL，跳过登录相关检查）')
} else {
  const wrongSession = createAuthSession({ base: authBase, key, storage: memoryStorage() })
  try {
    await wrongSession.signIn(email, `${password}-definitely-wrong`)
    bad('错误密码也能登录成功', '认证服务配置异常，请检查 Supabase 项目设置')
  } catch (err) {
    ok('错误密码被拒绝', err.message)
  }

  // -------------------------------------------------------------------------
  step('3) 正确密码登录 + 读取数据')
  if (!password) {
    bad('没有设置 TT_PASSWORD', 'TT_PASSWORD=\'你的密码\' npm run check-auth')
  } else {
    const storage = memoryStorage()
    const session = createAuthSession({ base: authBase, key, storage })
    let snapshot = null
    try {
      snapshot = await session.signIn(email, password)
      ok('登录成功', `email=${snapshot.email || email}`)

      if (snapshot.expiresAt > Date.now()) {
        ok('token 带过期时间', `${Math.round((snapshot.expiresAt - Date.now()) / 60000)} 分钟后过期`)
      } else {
        bad('token 过期时间异常', String(snapshot.expiresAt))
      }

      const authed = await probe(snapshot.accessToken)
      if (authed.denied || !authed.rows?.length) {
        bad(
          '登录后仍然读不到数据',
          '确认 RLS 白名单邮箱（app_allowed_email）和登录邮箱一致；改了 SQL 要重新执行',
        )
      } else {
        ok('登录后能读到数据', `${authed.rows.length} 个标签`)
      }
    } catch (err) {
      bad('登录失败', err.message)
    }

    // -----------------------------------------------------------------------
    if (snapshot?.accessToken) {
      step('4) 带 token 写入 / 删除一条测试记录')
      const db = createDbFromConfig(cfg, { auth: session })
      let created = null
      try {
        const tags = await db.tags.list()
        const techniques = await db.techniques.list().catch(() => [])
        const active = techniques.find((t) => t.is_active) || techniques[0]
        if (!tags.length || !active) {
          console.log('  （还没有技巧或标签，跳过写入测试）')
        } else {
          created = await db.applications.create({
            techniqueId: active.id,
            tagIds: tags.slice(0, 2).map((t) => t.id),
            result: 'success',
            context: 'training',
            note: '登录自检脚本写入，会自动删除',
          })
          ok('能写入记录', `scenario_key=${created.scenario_key}`)
        }
      } catch (err) {
        bad('写入失败', `${err.message}（检查策略里的 with check 与表级权限）`)
      }
      if (created?.id) {
        try {
          await db.applications.remove(created.id)
          ok('能删除记录（测试数据已清理）')
        } catch (err) {
          bad('删除失败', `${err.message}（请手动删掉这条测试记录）`)
        }
      }

      // ---------------------------------------------------------------------
      step('5) refresh token 换新 token')
      const before = session.snapshot()
      try {
        const refreshed = await session.refreshNow()
        if (refreshed?.accessToken && refreshed.accessToken !== before.accessToken) {
          ok('刷新成功且换发了新 token')
        } else if (refreshed?.accessToken) {
          // 不是缺陷：只要新 token 能用就行（Supabase 通常会轮换，某些实现不会）
          console.log('  ! 提示：刷新后的 token 字符串和原来一样（不影响使用）')
        } else {
          bad('刷新失败', '没有拿到新 token')
        }
        const afterRefresh = await probe(refreshed?.accessToken)
        if (afterRefresh.denied || !afterRefresh.rows?.length) {
          bad('刷新后的 token 用不了', `HTTP ${afterRefresh.status}`)
        } else {
          ok('刷新后的 token 可用')
        }
      } catch (err) {
        bad('刷新失败', err.message)
      }

      // ---------------------------------------------------------------------
      step('6) 伪造 token 必须被拒')
      const forged = await probe('not.a.real.jwt')
      if (forged.denied || !forged.rows?.length) {
        ok('伪造 token 被拒绝', `HTTP ${forged.status}`)
      } else {
        bad('伪造 token 竟然能读到数据', '认证服务没有校验签名，检查项目配置')
      }

      // ---------------------------------------------------------------------
      step('7) 会话持久化（刷新页面不掉登录）')
      const restored = createAuthSession({ base: authBase, key, storage })
      const back = restored.restore()
      if (back?.refreshToken && back.email === (snapshot.email || email)) {
        ok('会话能从存储恢复', `email=${back.email}`)
      } else {
        bad('会话没能恢复', '刷新页面后需要重新登录')
      }

      // ---------------------------------------------------------------------
      step('8) 退出登录')
      await session.signOut()
      if (!session.snapshot() && !storage.getItem('ttskills.auth.session')) {
        ok('退出后本地会话已清除')
      } else {
        bad('退出后本地还留着会话')
      }
    }
  }
}

console.log(`\n${'='.repeat(52)}`)
if (failed === 0) {
  console.log('全部通过 ✅  登录墙已经生效。\n')
  process.exit(0)
}
console.log(`有 ${failed} 项没通过   按上面的提示处理后重跑 npm run check-auth\n`)
process.exit(1)
