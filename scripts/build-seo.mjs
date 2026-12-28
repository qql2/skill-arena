#!/usr/bin/env node
/**
 * 构建期生成可被搜索引擎索引的公开页面（2026-12-26）
 * ---------------------------------------------------------------------------
 * 为什么是构建期静态 HTML：线上是 hash 路由 SPA + 登录墙，爬虫拿到的是空 div。
 * 这里在 `vite build` 之后往 dist/ 写 3 类公开内容，不需要 SSR 服务：
 *
 *   dist/index.html      给首页注入 canonical / OG / JSON-LD，并在 #root 放静态落地页
 *                        （JS 挂载后 React 会把它替换成应用；不跑 JS 的爬虫看到的是正文）
 *   dist/demo/index.html 示例技巧库：4 条示例技巧 + 5 场示例对战按站内 Elo 公式重放的榜单
 *   dist/guide/index.html 使用说明 + FAQ（长尾词）
 *   dist/sitemap.xml / dist/robots.txt / dist/seo-beacon.js（公开页访问计数）
 *
 * 站点域名从 VITE_SITE_URL 读（不在代码里写死部署地址）；没设时仍生成页面，
 * 只是跳过 canonical 与 sitemap。数据只用 src/lib/starter.js 的示例，不碰真实库。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildStarterPayload } from '../src/lib/starter.js'
import { eloDelta, START_RATING } from '../src/db/normalize.js'
import {
  LANDING_CTAS,
  LANDING_FAQ,
  LANDING_FAQ_TITLE,
  LANDING_FIELDS,
  LANDING_FOOTER,
  LANDING_HERO,
  LANDING_STEPS,
  LANDING_STEPS_TITLE,
} from '../src/lib/landing-content.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DIST = join(ROOT, 'dist')

const SITE = String(process.env.VITE_SITE_URL || '').trim().replace(/\/+$/, '')
const DB_BASE = (() => {
  let base = String(process.env.VITE_DB_URL || '').trim().replace(/\/+$/, '')
  if (/^https?:\/\/[^/]+\.supabase\.co$/i.test(base)) base += '/rest/v1'
  return base
})()
const DB_KEY = String(process.env.VITE_DB_KEY || '').trim()
const BEACON_READY = Boolean(DB_BASE && (DB_KEY || !/\.supabase\.co/i.test(DB_BASE)))
const SITE_NAME = '技巧竞技场 · Skill Arena'
const SITE_DESC =
  '技巧竞技场（Skill Arena）：把任意领域的技巧两两放进具体场景对决，按 Elo 积分排出现什么场景下哪个技巧真管用。开源、可自托管，AI 助手也能接入。'
const TAG_NAMES = {
  neck: '颈',
  sitting: '坐',
  standing: '站',
  shoulder: '肩',
  desk_work: '伏案',
}

const esc = (value) =>
  String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

const href = (path) => `${SITE}${path}`
const jsonLd = (data) => `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`

/** 统一的极简样式：移动优先、竖排卡片、亮暗两套配色 */
const BASE_CSS = `
:root{--bg:#fdf8f4;--card:#fff;--fg:#1f1b16;--faint:#6b6257;--line:#e8ded3;--accent:#8b4a12;--accent-2:#f4e4d2;--chip:#f1e7db}
@media (prefers-color-scheme:dark){:root{--bg:#15120f;--card:#1f1b16;--fg:#f0e8df;--faint:#b3a899;--line:#3a332b;--accent:#ffb77a;--accent-2:#3b2a1a;--chip:#2a241e}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
a{color:var(--accent)}
.seo-page{max-width:720px;margin:0 auto;padding:20px 18px 56px}
.seo-top{display:flex;align-items:center;gap:10px;font-weight:700;font-size:18px;margin-bottom:18px}
.seo-top a{text-decoration:none;color:var(--fg)}
.seo-hero h1{font-size:30px;line-height:1.3;letter-spacing:-.3px;margin:10px 0 12px}
.seo-lead{color:var(--faint);font-size:17px;margin:0 0 18px}
.seo-cta{display:flex;flex-wrap:wrap;gap:10px;margin:18px 0 8px}
.seo-btn{display:inline-block;background:var(--accent);color:#fff;text-decoration:none;font-weight:600;padding:11px 18px;border-radius:999px}
.seo-btn.ghost{background:transparent;color:var(--accent);border:1px solid var(--accent)}
@media (prefers-color-scheme:dark){.seo-btn{color:#2a1a0c}}
.seo-cards{display:grid;gap:12px;margin:22px 0}
.seo-card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px 16px}
.seo-card h2,.seo-card h3{font-size:17px;margin:0 0 6px}
.seo-card p{margin:0;color:var(--faint);font-size:15px}
.seo-chips{display:flex;flex-wrap:wrap;gap:8px;padding:0;margin:10px 0 0;list-style:none}
.seo-chips li{background:var(--chip);border-radius:999px;padding:4px 12px;font-size:14px}
.seo-rank{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.seo-rank li{display:flex;align-items:baseline;gap:10px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:10px 14px}
.seo-rank .pos{font-weight:700;color:var(--accent);min-width:26px}
.seo-rank .name{font-weight:600;flex:1}
.seo-rank .score{font-variant-numeric:tabular-nums;font-weight:700}
.seo-rank .sub{display:block;color:var(--faint);font-size:13px;font-weight:400}
.seo-section{margin-top:30px}
.seo-section>h2{font-size:20px;margin:0 0 12px}
.seo-faq details{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px 16px;margin-bottom:10px}
.seo-faq summary{font-weight:600;cursor:pointer}
.seo-faq p{margin:8px 0 0;color:var(--faint);font-size:15px}
.seo-foot{margin-top:36px;padding-top:16px;border-top:1px solid var(--line);color:var(--faint);font-size:14px}
.seo-battle{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:10px 14px;margin-bottom:8px;font-size:15px}
.seo-battle .win{font-weight:700}
.seo-battle .note{color:var(--faint);font-size:14px}
`

/* ------------------------------------------------------------------------- */
/* 示例库榜单：用站内同一套 eloDelta 从 5 场示例对战重放得到                      */
/* ------------------------------------------------------------------------- */
function replayDemo()
{
  const payload = buildStarterPayload()
  const techniques = new Map(payload.techniques.map((t) => [t.id, t]))
  const battles = [...payload.battles].sort((a, b) => {
    const ka = `${a.occurred_on}|${a.created_at}|${a.id}`
    const kb = `${b.occurred_on}|${b.created_at}|${b.id}`
    return ka.localeCompare(kb)
  })
  const state = new Map() // `${scenario_key}|${technique_id}` → {rating,battles,wins,losses}
  const keyOf = (scenario, id) => `${scenario}|${id}`
  const entryOf = (scenario, id) => {
    const k = keyOf(scenario, id)
    if (!state.has(k)) {
      state.set(k, { scenarioKey: scenario, techniqueId: id, rating: START_RATING, battles: 0, wins: 0, losses: 0 })
    }
    return state.get(k)
  }
  for (const b of battles) {
    const a = entryOf(b.scenario_key, b.a_id)
    const bb = entryOf(b.scenario_key, b.b_id)
    const { deltaA, deltaB } = eloDelta({
      ratingA: a.rating,
      battlesA: a.battles,
      ratingB: bb.rating,
      battlesB: bb.battles,
      result: b.result,
    })
    a.rating += deltaA
    bb.rating += deltaB
    a.battles += 1
    bb.battles += 1
    if (b.result === 'a') {
      a.wins += 1
      bb.losses += 1
    } else {
      bb.wins += 1
      a.losses += 1
    }
  }
  const scenarios = []
  for (const scenarioKey of [...new Set(battles.map((b) => b.scenario_key))]) {
    const rows = [...state.values()]
      .filter((row) => row.scenarioKey === scenarioKey)
      .map((row) => {
        const t = techniques.get(row.techniqueId)
        return {
          ...row,
          name: t?.name || row.techniqueId,
          winRate: row.battles ? row.wins / row.battles : 0,
          scenarioKey,
        }
      })
      .sort((a, b) => b.rating - a.rating || b.battles - a.battles || a.name.localeCompare(b.name, 'zh-Hans-CN'))
    const label = scenarioKey
      .split('+')
      .map((id) => TAG_NAMES[id] || id)
      .join(' · ')
    scenarios.push({ scenarioKey, label, rows, battles: battles.filter((b) => b.scenario_key === scenarioKey) })
  }
  return { payload, techniques, battles, scenarios }
}

const scenarioLinkText = (label) => `「${label}」`

/* ------------------------------------------------------------------------- */
/* 页面模板                                                                    */
/* ------------------------------------------------------------------------- */
function htmlDocument({ title, description, canonical, headExtra = '', body, scripts = [] }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#ffffff">
<link rel="icon" type="image/svg+xml" href="${href('/favicon.svg')}">
<link rel="apple-touch-icon" href="${href('/apple-touch-icon.png')}">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${canonical ? `<link rel="canonical" href="${esc(canonical)}">` : ''}
<meta property="og:type" content="website">
<meta property="og:site_name" content="${esc(SITE_NAME)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
${canonical ? `<meta property="og:url" content="${esc(canonical)}">` : ''}
<meta property="og:image" content="${href('/icon-512.png')}">
<meta name="twitter:card" content="summary">
<style>${BASE_CSS}</style>
${headExtra}
</head>
<body>
${body}
${scripts.map((src) => `<script src="${esc(src)}" defer></script>`).join('\n')}
</body>
</html>
`
}

const beaconTag = () => (BEACON_READY ? ['/seo-beacon.js'] : [])

function topNav() {
  return `<header class="seo-top"><a href="${href('/')}"><span aria-hidden="true">🏆</span> ${esc(SITE_NAME)}</a></header>`
}

/** 落地页链接目标 → 静态页 href（React 版见 src/views/LandingView.jsx 的 APP_HREFS） */
function landingStaticHref(to) {
  return (
    {
      demo: href('/demo/'),
      guide: href('/guide/'),
      login: href('/#/login'),
      signup: href('/#/signup'),
      github: 'https://github.com/qql2/skill-arena',
    }[to] || href('/')
  )
}

/** 落地页片段 → HTML：字符串转义；{ strong } 加粗；{ to } 链接 */
function landingRichText(parts) {
  return (parts || [])
    .map((part) => {
      if (typeof part === 'string') return esc(part)
      if (part.strong) return `<strong>${esc(part.text)}</strong>`
      return `<a href="${esc(landingStaticHref(part.to))}">${esc(part.text)}</a>`
    })
    .join('')
}

/** 文案统一来自 src/lib/landing-content.js：与 React 版落地页（未登录访问 /）保持同一份 */
function landingBody() {
  return `<main class="seo-page seo-landing">
${topNav()}
<section class="seo-hero">
<h1>${LANDING_HERO.titleLines.map(esc).join('<br>')}</h1>
<p class="seo-lead">${landingRichText(LANDING_HERO.lead)}</p>
<div class="seo-cta">
${LANDING_CTAS.map((cta) => `<a class="seo-btn${cta.ghost ? ' ghost' : ''}" href="${esc(landingStaticHref(cta.to))}">${esc(cta.label)}</a>`).join('\n')}
</div>
</section>
<section class="seo-cards" aria-label="${esc(LANDING_STEPS_TITLE)}">
${LANDING_STEPS.map((step) => `<article class="seo-card"><h2>${esc(step.title)}</h2><p>${esc(step.body)}</p></article>`).join('\n')}
</section>
<section class="seo-section">
<h2>${esc(LANDING_FIELDS.title)}</h2>
<p class="seo-lead" style="margin-bottom:6px">${esc(LANDING_FIELDS.lead)}</p>
<ul class="seo-chips">
${LANDING_FIELDS.items.map((field) => `<li>${esc(field)}</li>`).join('')}
</ul>
</section>
<section class="seo-section seo-faq">
<h2>${esc(LANDING_FAQ_TITLE)}</h2>
${LANDING_FAQ.map((item, i) => `<details${i === 0 ? ' open' : ''}><summary>${esc(item.q)}</summary><p>${landingRichText(item.a)}</p></details>`).join('\n')}
</section>
<footer class="seo-foot">${LANDING_FOOTER.map((link) => `${link.emoji} <a href="${esc(landingStaticHref(link.to))}"${link.to === 'github' ? ' rel="noopener"' : ''}>${esc(link.text)}</a>`).join(' · ')}</footer>
</main>`
}

function landingJsonLd() {
  const faq = [
    ['技巧竞技场（Skill Arena）是什么？', '一个让技巧互相比的排行工具：把技巧两两放进同一个具体场景对决，按 Elo 积分排高低，回答「什么场景下，哪条技巧真管用」。'],
    ['它和收藏夹、笔记软件有什么区别？', '收藏夹只负责存，不告诉你哪条有用。这里每条技巧都要在具体场景里接受胜负检验，换个场景排名重新算。'],
    ['要不要注册？', '看示例不用登录；想建自己的知识库、多设备同步时再用邮箱注册。数据按知识库隔离。'],
    ['能自己部署或接入 AI 助手吗？', '能。项目以 AGPL-3.0 开源，可自托管；也带命令行工具与 Skill，AI 助手能抽对、记分、看榜。'],
  ]
  return jsonLd({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${SITE || ''}/#website`,
        url: `${SITE}/`,
        name: SITE_NAME,
        description: SITE_DESC,
        inLanguage: 'zh-CN',
      },
      {
        '@type': 'SoftwareApplication',
        name: '技巧竞技场 Skill Arena',
        applicationCategory: 'UtilitiesApplication',
        operatingSystem: 'Web',
        url: `${SITE}/`,
        description: SITE_DESC,
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'CNY' },
      },
      {
        '@type': 'FAQPage',
        mainEntity: faq.map(([q, a]) => ({
          '@type': 'Question',
          name: q,
          acceptedAnswer: { '@type': 'Answer', text: a },
        })),
      },
    ],
  })
}

function demoPage() {
  const { payload, techniques, battles, scenarios } = replayDemo()
  const techList = payload.techniques
  const rankHtml = scenarios
    .map(
      (sc) => `<section class="seo-section">
<h2>场景 ${esc(scenarioLinkText(sc.label))} 的 Elo 榜单</h2>
<ol class="seo-rank">
${sc.rows
  .map(
    (r, i) => `<li><span class="pos">#${i + 1}</span><span class="name">${esc(r.name)}<span class="sub">${r.battles} 场 ${r.wins} 胜 ${r.losses} 负 · 胜率 ${Math.round(r.winRate * 100)}%</span></span><span class="score">${r.rating}<span class="sub">Elo</span></span></li>`,
  )
  .join('\n')}
</ol>
</section>`,
    )
    .join('\n')
  const techHtml = techList
    .map(
      (t) => `<article class="seo-card" style="margin-bottom:10px">
<h3>${esc(t.name)}</h3>
<p>解决：${esc(t.problem || '—')}</p>
<p>怎么做：${esc(t.detail || '—')}</p>
</article>`,
    )
    .join('\n')
  const battleHtml = battles
    .map((b) => {
      const nameA = techniques.get(b.a_id)?.name || b.a_id
      const nameB = techniques.get(b.b_id)?.name || b.b_id
      const winner = b.result === 'a' ? nameA : nameB
      const loser = b.result === 'a' ? nameB : nameA
      const label = b.scenario_key
        .split('+')
        .map((id) => TAG_NAMES[id] || id)
        .join(' · ')
      return `<div class="seo-battle">「${esc(label)}」场景：<span class="win">${esc(winner)}</span> 胜 ${esc(loser)}<br><span class="note">${esc(b.occurred_on)}${b.note ? ` · ${esc(b.note)}` : ''}</span></div>`
    })
    .join('\n')

  const title = '示例技巧库：4 条技巧、5 场对决的 Elo 排行 | 技巧竞技场 · Skill Arena'
  const description =
    '技巧竞技场示例库：收下巴、抬高显示器、靠墙站、门框胸肌拉伸 4 条技巧，在「颈·坐」「肩·站」两个场景里打了 5 场，看看 Elo 积分榜怎么排出在什么场景下哪条技巧真管用。'

  const body = `<main class="seo-page">
${topNav()}
<section class="seo-hero">
<h1>示例技巧库：4 条技巧、5 场对决，Elo 排出来长这样</h1>
<p class="seo-lead">这是 Skill Arena 自带的示例：4 条颈肩放松技巧，在「${esc(scenarios.map((s) => s.label).join('」「'))}」两个场景里两两打了 5 场。榜单由站内同一套 Elo 公式重放这 5 场得到——不是打分投票，是同一场景下的胜负累积。</p>
<div class="seo-cta">
<a class="seo-btn" href="${href('/#/demo')}">打开交互版示例（免登录）</a>
<a class="seo-btn ghost" href="${href('/')}">返回首页</a>
</div>
</section>
${rankHtml}
<section class="seo-section">
<h2>这 4 条技巧分别是什么</h2>
${techHtml}
</section>
<section class="seo-section">
<h2>5 场示例对决</h2>
${battleHtml}
</section>
<section class="seo-section seo-faq">
<h2>怎么读这份榜单</h2>
<details open><summary>为什么同一条技巧在两个场景里分数不同？</summary><p>积分按「场景」独立计算：收下巴只在「颈 · 坐」场景打过，所以它只出现在这个场景的榜上。换个场景要重新打，答案永远带着场景上下文。</p></details>
<details><summary>一场胜负能涨多少分？</summary><p>由 Elo 期望胜率决定：赢得越出人意料涨得越多，赢下本就该赢的对手涨得少；对手强弱按对方当前积分算。</p></details>
</section>
<footer class="seo-foot">🚀 <a href="${href('/#/demo')}">打开交互版示例</a> · 📖 <a href="${href('/guide/')}">使用说明</a> · 🏠 <a href="${href('/')}">首页</a></footer>
</main>`

  const ld = jsonLd({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'ItemList',
        name: '示例技巧库 Elo 排行',
        numberOfItems: techList.length,
        itemListElement: techList.map((t, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          name: t.name,
          description: `${t.problem || ''} ${t.detail || ''}`.trim(),
        })),
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: '首页', item: `${SITE}/` },
          { '@type': 'ListItem', position: 2, name: '示例技巧库', item: `${SITE}/demo/` },
        ],
      },
    ],
  })

  return htmlDocument({
    title,
    description,
    canonical: SITE ? `${SITE}/demo/` : '',
    headExtra: ld,
    body,
    scripts: beaconTag(),
  })
}

function guidePage() {
  const title = '技巧竞技场怎么用：把「哪个技巧管用」变成可验证的排行 | Skill Arena'
  const description =
    '技巧竞技场上手指南：三步建库、为什么要两两对决 + Elo 而不是打分、适合哪些领域、怎么自托管部署、AI 助手怎么通过 CLI 接入。'
  const steps = [
    ['记下技巧', '把同一个问题的不同做法各记一条：解决什么问题、具体怎么做、从哪来（实战 / 视频 / 自己悟的）。'],
    ['挑场景、打标签', '比如「久坐脖子僵」「接发球」「写周报」——标签组合就是一个场景。场景键只在知识库内唯一，不同知识库互不串场。'],
    ['两两对决，看榜', '每次随机抽两条技巧（也可手动选），你当裁判点谁更管用。胜者涨分、负者掉分，Elo 排名按场景自动重算。'],
  ]
  const fields = ['乒乓球 / 羽毛球技术', '健身与康复动作', '学习方法与记忆', '写作与表达', '工作流与效率工具', 'AI 提示词写法', '做菜火候与步骤']
  const faq = [
    ['为什么用两两对决 + Elo，而不是直接打 1–5 星？', '打分容易全给 5 星、也说不清在什么场景下好用。两两对决只问「这个场景下这两条谁更管用」，比打分容易回答；Elo 让积分随对手强弱自动校正，场景之间互不污染。'],
    ['数据存在哪里，别人能看到吗？', '数据存在你自己的 Supabase / 自托管数据库里，按知识库做权限隔离（行级安全）。公开页只展示构建时固定的示例数据，不会暴露任何真实库内容。'],
    ['不部署服务器能用吗？', '能。不填数据库地址就是本地模式，数据存在这台设备的浏览器里，先看界面、记自己的技巧都可以；想多设备同步再注册账号或自己部署。'],
  ]

  const body = `<main class="seo-page">
${topNav()}
<section class="seo-hero">
<h1>技巧竞技场怎么用：把「哪个技巧管用」变成可验证的排行</h1>
<p class="seo-lead">收藏夹只负责存，不告诉你哪条有用。技巧竞技场让你把同一个问题的不同做法放到具体场景里两两比拼，用 Elo 积分给出有场景上下文的答案。</p>
<div class="seo-cta">
<a class="seo-btn" href="${href('/demo/')}">先看示例（免登录）</a>
<a class="seo-btn ghost" href="${href('/#/login')}">打开应用</a>
</div>
</section>
<section class="seo-section">
<h2>三步上手</h2>
<ol class="seo-rank">
${steps.map(([h, p], i) => `<li><span class="pos">${i + 1}</span><span class="name">${esc(h)}<span class="sub">${esc(p)}</span></span></li>`).join('\n')}
</ol>
</section>
<section class="seo-section">
<h2>适合哪些领域</h2>
<p class="seo-lead" style="margin-bottom:6px">任何「同一件事有好几种做法」的领域都能建库：</p>
<ul class="seo-chips">${fields.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
</section>
<section class="seo-section">
<h2>自己部署与 AI 接入</h2>
<div class="seo-card"><h3>自托管</h3><p>项目以 AGPL-3.0 开源：纯静态前端 + PostgREST 协议数据库（Supabase 或自建 PostgreSQL + PostgREST 的 Docker 编排），部署到 Cloudflare Pages 或任何静态托管即可。</p></div>
<div class="seo-card" style="margin-top:10px"><h3>AI 助手接入</h3><p>附带命令行工具与 Skill 说明文档，AI 助手可以像人一样建知识库、录技巧、抽对战、当裁判记分、看积分榜——与网页共用同一份 Elo 与抽签算法。</p></div>
<div class="seo-card" style="margin-top:10px"><h3>源代码</h3><p><a href="https://github.com/qql2/skill-arena" rel="noopener">github.com/qql2/skill-arena</a>（AGPL-3.0，自用、改造、自托管自由）。</p></div>
</section>
<section class="seo-section seo-faq">
<h2>常见问题</h2>
${faq.map(([q, a], i) => `<details${i === 0 ? ' open' : ''}><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('\n')}
</section>
<footer class="seo-foot">🚀 <a href="${href('/demo/')}">示例技巧库</a> · 🏠 <a href="${href('/')}">首页</a> · ⭐ <a href="https://github.com/qql2/skill-arena" rel="noopener">GitHub 开源（AGPL-3.0）</a></footer>
</main>`

  const ld = jsonLd({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Article',
        headline: '技巧竞技场怎么用：把「哪个技巧管用」变成可验证的排行',
        description,
        inLanguage: 'zh-CN',
        mainEntityOfPage: `${SITE}/guide/`,
      },
      {
        '@type': 'FAQPage',
        mainEntity: faq.map(([q, a]) => ({
          '@type': 'Question',
          name: q,
          acceptedAnswer: { '@type': 'Answer', text: a },
        })),
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: '首页', item: `${SITE}/` },
          { '@type': 'ListItem', position: 2, name: '使用说明', item: `${SITE}/guide/` },
        ],
      },
    ],
  })

  return htmlDocument({
    title,
    description,
    canonical: SITE ? `${SITE}/guide/` : '',
    headExtra: ld,
    body,
    scripts: beaconTag(),
  })
}

/* ------------------------------------------------------------------------- */
/* 公开页访问计数脚本（/seo-beacon.js）：静态页没有主应用 JS，单独发 page_view     */
/* ------------------------------------------------------------------------- */
function beaconScript() {
  return `/* 自动生成（scripts/build-seo.mjs）：公开静态页的 page_view 上报 */
(function () {
  try {
    var base = ${JSON.stringify(DB_BASE)};
    var key = ${JSON.stringify(DB_KEY)};
    if (!base) return;
    var VISITOR_KEY = 'sa_vid';
    var UTM_KEY = 'sa_utm';
    var fields = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
    var vid = null;
    try { vid = localStorage.getItem(VISITOR_KEY); } catch (e) {}
    if (!vid || !/^[A-Za-z0-9_-]{8,64}$/.test(vid)) {
      vid = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'v-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      vid = String(vid).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
      try { localStorage.setItem(VISITOR_KEY, vid); } catch (e) {}
    }
    var utm = {};
    var params = new URLSearchParams(location.search || '');
    var fresh = {};
    fields.forEach(function (f) { var v = params.get(f); if (v) fresh[f] = String(v).trim().slice(0, 80); });
    if (Object.keys(fresh).length) {
      try { localStorage.setItem(UTM_KEY, JSON.stringify(Object.assign({ ts: Date.now() }, fresh))); } catch (e) {}
      utm = fresh;
    } else {
      try {
        var saved = JSON.parse(localStorage.getItem(UTM_KEY) || 'null');
        if (saved && Date.now() - Number(saved.ts || 0) <= 30 * 86400000) {
          fields.forEach(function (f) { if (saved[f]) utm[f] = String(saved[f]).slice(0, 80); });
        }
      } catch (e) {}
    }
    var body = {
      visitor_id: vid,
      event: 'page_view',
      path: location.pathname,
      referrer: (document.referrer || '').slice(0, 300) || null
    };
    fields.forEach(function (f) { body[f] = utm[f] || null; });
    var headers = { 'Content-Type': 'application/json', Prefer: 'return=minimal' };
    if (key) { headers.apikey = key; headers.Authorization = 'Bearer ' + key; }
    fetch(base + '/analytics_events', {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body),
      keepalive: true
    }).catch(function () {});
  } catch (e) {}
})();
`
}

/* ------------------------------------------------------------------------- */
/* 主流程                                                                      */
/* ------------------------------------------------------------------------- */
function main() {
  if (!existsSync(DIST)) {
    console.error('[build-seo] 找不到 dist/：请先跑 vite build')
    process.exit(1)
  }
  if (!SITE) {
    console.warn('[build-seo] 未设置 VITE_SITE_URL：静态页照常生成，但跳过 canonical 与 sitemap')
  }

  // 1) 首页：注入 head 标签 + #root 静态落地页
  const indexPath = join(DIST, 'index.html')
  let indexHtml = readFileSync(indexPath, 'utf8')
  const headInjection = `${SITE ? `<link rel="canonical" href="${esc(`${SITE}/`)}">` : ''}
<meta property="og:type" content="website">
<meta property="og:site_name" content="${esc(SITE_NAME)}">
<meta property="og:title" content="${esc(SITE_NAME)}">
<meta property="og:description" content="${esc(SITE_DESC)}">
${SITE ? `<meta property="og:url" content="${esc(`${SITE}/`)}">` : ''}
<meta property="og:image" content="${href('/icon-512.png')}">
<meta name="twitter:card" content="summary">
<style>${BASE_CSS}</style>
<script>/* 2026-12-28 修首屏闪烁：静态落地页与 React 落地页逐像素一致，只有「它肯定不是最终页面」时才先藏：
   ① 有登录会话（根地址会直接进应用）；② 打开的是子页面（hash 有路径）；③ 站点没有云端账号（根地址也直接进应用）。
   其余情况（匿名打开首页）让它先画出来，React 接管时画面不变，零闪烁。
   不跑 JS 时没有 app-booting 类，内容照常可见可索引。 */
(function(){
  try {
    var hashPath = location.hash.replace(/^#/, '');
    if (hashPath.charAt(0) === '/') hashPath = hashPath.slice(1);
    hashPath = hashPath.split('?')[0];
    var hasSession = false;
    try { hasSession = !!localStorage.getItem('ttarena.auth.session'); } catch (e) {}
    if (${DB_BASE ? 'false' : 'true'} || hashPath || hasSession) document.documentElement.classList.add('app-booting');
  } catch (e) {}
})();</script>
<style>html.app-booting #root .seo-page { display: none; }</style>
${landingJsonLd()}`
  if (!indexHtml.includes('property="og:type"')) {
    indexHtml = indexHtml.replace('</head>', `${headInjection}\n</head>`)
  }
  if (!indexHtml.includes('class="seo-page seo-landing"')) {
    const emptyRoot = indexHtml.match(/<div id="root">\s*<\/div>/)
    if (emptyRoot) indexHtml = indexHtml.replace(emptyRoot[0], `<div id="root">${landingBody()}</div>`)
    else console.warn('[build-seo] dist/index.html 里没找到空的 <div id="root"></div>：落地页未注入')
  }
  writeFileSync(indexPath, indexHtml)

  // 2) /demo/ 与 /guide/
  for (const [dir, html] of [
    ['demo', demoPage()],
    ['guide', guidePage()],
  ]) {
    mkdirSync(join(DIST, dir), { recursive: true })
    writeFileSync(join(DIST, dir, 'index.html'), html)
  }

  // 3) robots / sitemap / beacon
  // 注意：Cloudflare 的托管 robots 会在最前面拼一段（把 Baiduspider 等写成 Disallow: /）。
  // 按 robots.txt 规范，针对具体 UA 的组优先于通配组 —— 这里显式给 Baiduspider 一个 Allow 组，
  // 否则百度收录会被 Cloudflare 的 AI 爬虫默认策略拦掉。
  const robots =
    `User-agent: *\nAllow: /\n\nUser-agent: Baiduspider\nAllow: /\n` +
    (SITE ? `\nSitemap: ${SITE}/sitemap.xml\n` : '')
  writeFileSync(join(DIST, 'robots.txt'), robots)
  if (SITE) {
    const lastmod = new Date().toISOString().slice(0, 10)
    const urls = ['/', '/demo/', '/guide/']
    writeFileSync(
      join(DIST, 'sitemap.xml'),
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
        .map((u) => `  <url><loc>${SITE}${u}</loc><lastmod>${lastmod}</lastmod></url>`)
        .join('\n')}\n</urlset>\n`,
    )
  }
  if (BEACON_READY) writeFileSync(join(DIST, 'seo-beacon.js'), beaconScript())

  console.log(
    `[build-seo] ok: index(+landing) /demo/ /guide/${SITE ? ' sitemap' : ''}${BEACON_READY ? ' beacon' : ''}${SITE ? ` site=${SITE}` : ''}`,
  )
}

main()
