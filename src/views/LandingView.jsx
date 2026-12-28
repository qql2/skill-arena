/**
 * 未登录访客的公开首页（2026-12-27）
 * ---------------------------------------------------------------------------
 * 未登录访问 `/`（空 hash 或 `#/`）时由 App.jsx 直接渲染本组件，不再是登录页：
 *   · 内容来自 src/lib/landing-content.js —— 与 build-seo 注入的静态落地页同一份文案
 *   · 样式沿用 .seo-page / .seo-* 类名（src/styles/landing.css），手机端竖排卡片
 *   · 所有链接都是 hash 路由或站内静态页；点「登录 / 注册」进 #/login、#/signup，#/demo 免登录可看
 * 已登录用户访问 `/` 仍走原来的排行榜首页，不到这里。
 */

import { Fragment } from 'react'
import {
  LANDING_CTAS,
  LANDING_FAQ,
  LANDING_FAQ_TITLE,
  LANDING_FIELDS,
  LANDING_FOOTER,
  LANDING_HERO,
  LANDING_SITE_NAME,
  LANDING_STEPS,
  LANDING_STEPS_TITLE,
} from '../lib/landing-content.js'

const APP_HREFS = {
  demo: '#/demo',
  guide: '/guide/',
  login: '#/login',
  signup: '#/signup',
  github: 'https://github.com/qql2/skill-arena',
}

function appHref(to) {
  return APP_HREFS[to] || '#/'
}

function RichText({ parts }) {
  return parts.map((part, i) => {
    if (typeof part === 'string') return <Fragment key={i}>{part}</Fragment>
    if (part.strong) return <strong key={i}>{part.text}</strong>
    return (
      <a key={i} href={appHref(part.to)} {...(part.to === 'github' ? { rel: 'noopener' } : {})}>
        {part.text}
      </a>
    )
  })
}

export default function LandingView() {
  return (
    <main className="seo-page seo-landing">
      <header className="seo-top">
        <a href="#/">
          <span aria-hidden="true">🏆</span> {LANDING_SITE_NAME}
        </a>
      </header>
      <section className="seo-hero">
        <h1>
          {LANDING_HERO.titleLines.map((line, i) => (
            <Fragment key={line}>
              {i > 0 && <br />}
              {line}
            </Fragment>
          ))}
        </h1>
        <p className="seo-lead">
          <RichText parts={LANDING_HERO.lead} />
        </p>
        <div className="seo-cta">
          {LANDING_CTAS.map((cta) => (
            <a
              key={cta.to}
              className={`seo-btn${cta.ghost ? ' ghost' : ''}`}
              href={appHref(cta.to)}
            >
              {cta.label}
            </a>
          ))}
        </div>
      </section>
      <section className="seo-cards" aria-label={LANDING_STEPS_TITLE}>
        {LANDING_STEPS.map((step) => (
          <article key={step.title} className="seo-card">
            <h2>{step.title}</h2>
            <p>{step.body}</p>
          </article>
        ))}
      </section>
      <section className="seo-section">
        <h2>{LANDING_FIELDS.title}</h2>
        <p className="seo-lead" style={{ marginBottom: 6 }}>
          {LANDING_FIELDS.lead}
        </p>
        <ul className="seo-chips">
          {LANDING_FIELDS.items.map((field) => (
            <li key={field}>{field}</li>
          ))}
        </ul>
      </section>
      <section className="seo-section seo-faq">
        <h2>{LANDING_FAQ_TITLE}</h2>
        {LANDING_FAQ.map((item, i) => (
          <details key={item.q} open={i === 0}>
            <summary>{item.q}</summary>
            <p>
              <RichText parts={item.a} />
            </p>
          </details>
        ))}
      </section>
      <footer className="seo-foot">
        {LANDING_FOOTER.map((link, i) => (
          <Fragment key={link.to}>
            {i > 0 && ' · '}
            {link.emoji}{' '}
            <a
              href={appHref(link.to)}
              {...(link.to === 'github' ? { rel: 'noopener' } : {})}
            >
              {link.text}
            </a>
          </Fragment>
        ))}
      </footer>
    </main>
  )
}
