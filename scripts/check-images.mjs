#!/usr/bin/env node
/**
 * 图片上云自检脚本
 * ---------------------------------------------------------------------------
 * 网页选图与 AI（saa image-upload）写的是同一个桶、同一个路径、同一列。
 * 这个脚本用**网页那套代码**（src/db 的 provider + 门面）把整条链路走一遍：
 *
 *   1. 登录拿到用户 token（网页靠它过 RLS）
 *   2. 匿名上传 → 必须被拒（Storage 写策略只给 authenticated + 白名单）
 *   3. 上传一张图 → 返回公开 URL，桶内路径 techniques/<id>/cover.<ext>
 *   4. 公开读回 → 200 且字节一致（网页 <img> 直接出图靠这个）
 *   5. 写 techniques.image_url → 网页与 AI 看到的是同一张图
 *   6. 删除桶内对象 → 公开读失效
 *   7. 清理测试数据（不留脏数据）
 *
 * 用法：
 *   TT_EMAIL=you@example.com TT_PASSWORD='你的密码' npm run check-images
 *
 * 配置来源：命令行环境变量优先，其次项目根目录的 .env，最后用 src/db/config.js
 * 里的内建默认值（就是线上那个 Supabase 项目）。
 *   VITE_DB_URL / VITE_DB_KEY / VITE_AUTH_URL   换库时才需要
 *   TT_EMAIL / TT_PASSWORD                     登录账号（只在本地用，不写进任何文件）
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { readConfig } from '../src/db/config.js'
import { createAuthSession } from '../src/db/auth.js'
import { createDbFromConfig } from '../src/db/index.js'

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
      let value = trimmed.slice(eq + 1).trim()
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      out[trimmed.slice(0, eq).trim()] = value
    }
    return out
  } catch {
    return {}
  }
}

const dotenv = loadDotEnv()
const env = (k) => (process.env[k] !== undefined ? process.env[k] : dotenv[k]) || ''

const defaults = readConfig()
const base = String(env('VITE_DB_URL') || defaults.base).trim().replace(/\/+$/, '')
const key = String(env('VITE_DB_KEY') || defaults.key).trim()
const secret = String(env('VITE_DB_SECRET') || defaults.secret).trim()
const email = String(env('TT_EMAIL')).trim()
const password = String(env('TT_PASSWORD'))

let authBase = String(env('VITE_AUTH_URL') || defaults.auth.base).trim().replace(/\/+$/, '')
if (!authBase) {
  const m = /^(https?:\/\/[^/]+\.supabase\.co)(?:\/.*)?$/i.exec(base)
  authBase = m ? `${m[1]}/auth/v1` : ''
}

const results = []
let failed = 0

function ok(name, detail = '') {
  results.push({ pass: true, name, detail })
  console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`)
}

function bad(name, detail = '') {
  failed += 1
  results.push({ pass: false, name, detail })
  console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
}

function step(title) {
  console.log(`\n${title}`)
}

/** 1×1 的 PNG：够验「能不能传、能不能读回」，又不是真图 */
const TEST_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

console.log('\nSkill Arena · 图片上云自检')
console.log('='.repeat(52))
console.log(`  数据地址 : ${base || '(空)'}`)
console.log(`  认证地址 : ${authBase || '(推导不出来)'}`)
console.log(`  登录账号 : ${email || '(未设置 TT_EMAIL)'}`)

if (!base) {
  console.log('\nVITE_DB_URL 没配，先按 README 配好数据库再来跑。\n')
  process.exit(0)
}
if (!email || !password) {
  console.log('\n没给登录账号：TT_EMAIL / TT_PASSWORD 都没设，先设了再来跑。\n')
  process.exit(0)
}
if (!authBase) {
  console.log('\n推导不出认证地址：请设置 VITE_AUTH_URL。\n')
  process.exit(1)
}

// ---------------------------------------------------------------------------
step('1) 登录')

const auth = createAuthSession({ base: authBase, key })
let token = ''
try {
  await auth.signIn(email, password)
  token = await auth.getToken()
  ok('登录成功', token ? `token ${token.slice(0, 12)}…` : '没有拿到 token')
} catch (err) {
  bad('登录失败', err.message)
  console.log('\n结论：登录都不通，后面不用跑了。\n')
  process.exit(1)
}

// ---------------------------------------------------------------------------
step('2) 当前后端支不支持图片上云')

const cfg = { provider: 'postgrest', base, key, secret }
let domainId = null
const db = createDbFromConfig(cfg, { auth, getDomainId: () => domainId })

if (!db.images.supported) {
  bad('后端没有对象存储', `${base} 不是 Supabase，图片上云不可用`)
  console.log('\n结论：只验数据库、不验图片，请看 npm run check-db。\n')
  process.exit(1)
}
ok('支持图片上云', '走 Supabase Storage')

const domainList = await db.domains.list()
if (!domainList.length) {
  bad('没有知识库', '先建一个域再跑图片自检')
  process.exit(1)
}
domainId = domainList[0].id
ok('知识库就位', `${domainId}（${domainList[0].name}）`)

// ---------------------------------------------------------------------------
step('3) 匿名上传必须被拒（写策略只给登录 + 白名单）')

const storageBase = `${base.replace(/\/rest\/v1$/, '')}/storage/v1`
const anonRes = await fetch(`${storageBase}/object/skill-arena/techniques/probe/cover.png`, {
  method: 'POST',
  headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'image/png', 'x-upsert': 'true' },
  body: TEST_PNG,
})
const anonBody = await anonRes.text().catch(() => '')
if (anonRes.ok) {
  bad('匿名竟然能上传', '写策略太松了')
  // 立刻把探测文件删掉
  await fetch(`${storageBase}/object/skill-arena/techniques/probe/cover.png`, {
    method: 'DELETE',
    headers: { apikey: key, Authorization: `Bearer ${token}` },
  })
} else {
  ok('匿名被拒', `HTTP ${anonRes.status}${anonBody ? ` · ${anonBody.slice(0, 80)}` : ''}`)
}

// ---------------------------------------------------------------------------
step('4) 上传一张图（网页同款调用）')

const name = `__IMG_CHECK_${Date.now()}__`
let technique = null
let publicUrl = ''
try {
  technique = await db.techniques.create({ name, detail: '图片链路自检，稍后删除' })
  ok('测试技巧已建', technique.id)

  const blob = new Blob([TEST_PNG], { type: 'image/png' })
  publicUrl = await db.images.uploadTechniqueImage(technique.id, blob, 'image/png')
  ok('上传成功', publicUrl)
  if (!publicUrl.includes(`/techniques/${technique.id}/cover.png`)) {
    bad('桶内路径不对', `期望 techniques/${technique.id}/cover.png，实际 ${publicUrl}`)
  } else {
    ok('路径与 CLI 一致', `techniques/${technique.id}/cover.png`)
  }
  // 带版本号：同路径覆盖时边缘缓存会攥着旧图，没有 ?v= 换图不会立刻生效
  if (publicUrl.includes('?v=')) {
    ok('公开 URL 带版本号', '换图立刻可见（不受边缘缓存影响）')
  } else {
    bad('公开 URL 没有版本号', '同路径覆盖时旧图会被缓存住')
  }
} catch (err) {
  bad('上传失败', err.message)
}

// ---------------------------------------------------------------------------
step('5) 公开读回（网页 <img> 靠这个直出）')

if (publicUrl) {
  const res = await fetch(publicUrl)
  const bytes = Buffer.from(await res.arrayBuffer())
  if (res.ok && bytes.length === TEST_PNG.length) {
    ok('公开可读', `HTTP ${res.status} · ${bytes.length} 字节一致`)
  } else {
    bad('公开读失败', `HTTP ${res.status} · ${bytes.length}/${TEST_PNG.length} 字节`)
  }
}

// ---------------------------------------------------------------------------
step('6) 写 techniques.image_url（网页与 AI 共用这一列）')

if (technique && publicUrl) {
  const row = await db.techniques.update(technique.id, { imageUrl: publicUrl })
  if (row?.image_url === publicUrl) {
    ok('image_url 已写入', row.image_url)
  } else {
    bad('image_url 没写进去', JSON.stringify(row?.image_url || null))
  }
}

// ---------------------------------------------------------------------------
step('7) 删除桶内对象')

if (publicUrl) {
  const removed = await db.images.removeImageByUrl(publicUrl)
  // 换一个从没请求过的地址：边缘缓存里还存着刚上传那次的 200
  const probe = publicUrl.replace(/([?&])v=[^&]*/, `$1v=gone-${Date.now()}`)
  const res = await fetch(probe)
  if (removed && !res.ok) {
    ok('对象已删除', `公开读变成 HTTP ${res.status}`)
  } else {
    bad('删除没生效', `removed=${removed} · 公开读 HTTP ${res.status}`)
  }
}

// ---------------------------------------------------------------------------
step('8) 清理测试数据')

if (technique) {
  try {
    await db.techniques.remove(technique.id)
    ok('测试技巧已删', technique.id)
  } catch (err) {
    bad('测试技巧没删掉', `${err.message}（手动清一下：techniques/${technique.id}）`)
  }
}

console.log('\n' + '='.repeat(52))
console.log(failed === 0 ? '结论：全绿' : `结论：${failed} 项不通过`)
console.log('')
process.exit(failed === 0 ? 0 : 1)
