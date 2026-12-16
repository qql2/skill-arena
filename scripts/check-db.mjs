#!/usr/bin/env node
/**
 * skill-arena 数据库自检
 * ---------------------------------------------------------------------------
 *   npm run check-db
 *
 * 依次检查（匿名模式只能验证到「连接 + RLS 生效」；登录墙下完整检查用登录 JWT）：
 *   1. 能不能连上（地址、key、网络）
 *   2. domains / domain_stats 在不在（schema.sql 部署完整）
 *   3. 知识库清单能不能读出来
 *   4. RLS 是否生效（匿名读 domains 应该 0 行或 401，绝不能看到数据）
 *
 * 配置来源：环境变量优先，其次项目根目录 .env
 *   VITE_DB_URL / VITE_DB_KEY / VITE_DB_PROVIDER
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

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

console.log('\nskill-arena 数据库自检')
console.log('='.repeat(52))
console.log(`  地址 : ${base || '(空)'}`)

if (!base || !key) {
  console.log('')
  console.log('没有数据库可查：这是「本地模式」（数据只在浏览器里），自检无从跑起。')
  console.log('要查真库，先配置后再跑：')
  console.log('  cp .env.example .env.local   # 填 VITE_DB_URL 与 VITE_DB_KEY')
  console.log('  npm run check-db')
  console.log('')
  process.exit(0)
}

const headers = { apikey: key, Authorization: `Bearer ${key}` }

async function get(path) {
  const res = await fetch(`${base}/${path}`, { headers })
  return { status: res.status, body: await res.json().catch(() => null) }
}

let failed = 0
const ok = (name, detail = '') => console.log(`  \u2713 ${name}${detail ? ` — ${detail}` : ''}`)
const bad = (name, detail = '') => {
  failed += 1
  console.log(`  \u2717 ${name}${detail ? ` — ${detail}` : ''}`)
}

// 1. 连通性（RLS 开启时匿名 401/空结果都算连通 —— 拿到 HTTP 响应即链路通）
{
  const r = await get('domains?select=id&limit=1')
  if (r.status === 200 || r.status === 401) ok('连通数据库', r.status === 200 ? 'HTTP 200' : 'HTTP 401（RLS 生效，匿名被拒）')
  else bad('连不上', `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`)
}

// 2. 表结构：domain_stats 视图（匿名 401 属预期，登录后才能看到）
let domains = []
{
  const r = await get('domain_stats?select=domain_id,domain_name,technique_count,battle_count,tag_count')
  if (r.status === 401) {
    console.log('  · 登录墙已开启（匿名不可读）—— 完整检查请用登录用户在界面里验证')
  } else if (r.status !== 200) {
    bad('domain_stats 视图读不到', `HTTP ${r.status}（schema.sql 没部署完整？）`)
  } else if (!Array.isArray(r.body)) {
    bad('domain_stats 返回异常')
  } else {
    domains = r.body
    ok('domain_stats 视图可查', `${domains.length} 个知识库`)
  }
}

// 3. 知识库清单
if (domains.length) {
  const summary = domains
    .map((d) => `${d.domain_name}: ${d.technique_count}技巧/${d.battle_count}对战`)
    .join('，')
  console.log(`  · ${summary}`)
}

// 4. RLS：匿名绝不能读到业务数据
{
  const r = await get('techniques?select=id&limit=5')
  const leaked = r.status === 200 && Array.isArray(r.body) && r.body.length > 0
  if (leaked) bad('匿名读到了 techniques 数据！RLS 没生效，立即检查 security-supabase-auth.sql')
  else ok('RLS 生效（匿名读不到业务数据）', r.status === 200 ? '0 行' : `HTTP ${r.status}`)
}

console.log('')
process.exit(failed ? 1 : 0)
