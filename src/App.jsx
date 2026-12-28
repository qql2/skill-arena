import { useEffect, useRef, useState } from 'react'
import { AppProvider, useApp } from './lib/store.jsx'
import { track } from './lib/analytics.js'
import { usePendingActivity } from './lib/activity.js'
import { hapticFeedback } from './lib/haptics.js'
import {
  DEFAULT_ROUTE_PATH,
  isPrimaryId,
  primaryIdOf,
  primaryPathOf,
} from './lib/route.js'
import { TechniqueDetail } from './components/TechniqueDetail.jsx'
import { DomainSwitcher } from './components/DomainSwitcher.jsx'
import { AppearanceDialog } from './components/AppearanceDialog.jsx'
import { AgentHandoffDialog } from './components/AgentHandoff.jsx'
import { SnackbarHost, Tabs, IconButton, Button, Icon, MenuButton } from './ui/index.jsx'
import LoginView from './views/LoginView.jsx'
import ResetPasswordView from './views/ResetPasswordView.jsx'
import WelcomeGuide from './components/WelcomeGuide.jsx'
import DuelView from './views/DuelView.jsx'
import TechniquesView from './views/TechniquesView.jsx'
import ScenariosView from './views/ScenariosView.jsx'
import HistoryView from './views/HistoryView.jsx'
import DomainsView from './views/DomainsView.jsx'
import DemoView from './views/DemoView.jsx'
import LandingView from './views/LandingView.jsx'
import PlanView from './views/PlanView.jsx'
import AnkiView from './views/AnkiView.jsx'
import ReviewView from './views/ReviewView.jsx'

/**
 * 未登录也能看的页面：登录/注册、邮件落地页、只读示例页。
 * 其余页面在配了账号体系的站点上一律先回登录页。
 */
const PUBLIC_PATHS = ['login', 'signup', 'verify', 'demo']

/**
 * MD3 一级目的地 3–5 个：底部 navigation bar 与桌面 top tabs 共用这份列表。
 * 记录、知识库管理属于二级页面，入口收进顶栏「更多」菜单。
 */
const PRIMARY_TABS = [
  // 「复习」是每天真正会打开的目的地，放在第一位
  { id: 'review', label: '复习', short: '复习', icon: 'review' },
  // 「排行榜 / 对战」合并成一个一级目的地，内部用 primary tabs 切换
  { id: 'arena', label: '对决', short: '对决', icon: 'arena' },
  { id: 'techniques', label: '技巧', short: '技巧', icon: 'technique' },
  { id: 'scenarios', label: '场景', short: '场景', icon: 'scenario' },
]

const SECONDARY_PAGES = {
  plan: { title: '套餐与额度', icon: 'premium' },
  anki: { title: '记忆卡', icon: 'cards' },
  history: { title: '对战记录', icon: 'history' },
  domains: { title: '知识库管理', icon: 'domain' },
}

const MORE_ITEMS = Object.entries(SECONDARY_PAGES).map(([id, page]) => ({
  id,
  label: page.title,
  icon: page.icon,
}))

// 外观不是页面，是顶栏「更多」里的一个设置项：点了开面板，不切路由
const APPEARANCE_ITEM = { id: 'appearance', label: '外观', icon: 'palette' }

function parseHash() {
  const raw = window.location.hash.replace(/^#\/?/, '')
  const [path, qs] = raw.split('?')
  // 空 hash / `#/` 记为 ''：已登录（或本地模式）由 Shell 落到默认页；
  // 未登录访客由 Shell 渲染公开落地页（而不是登录页）
  return { path: path || '', params: new URLSearchParams(qs || '') }
}

function useHashRoute() {
  const [route, setRoute] = useState(parseHash)

  useEffect(() => {
    const onChange = () => setRoute(parseHash())
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])

  const navigate = (path, params) => {
    const qs = params ? new URLSearchParams(params).toString() : ''
    window.location.hash = `#/${path}${qs ? `?${qs}` : ''}`
    window.scrollTo({ top: 0 })
  }

  /** 只改地址栏、不新增历史记录（用于场景选择的实时同步，方便收藏/分享） */
  const replaceParams = (path, params) => {
    const qs = new URLSearchParams(params).toString()
    window.history.replaceState(null, '', `#/${path}${qs ? `?${qs}` : ''}`)
  }

  return { route, navigate, replaceParams }
}

/** 顶部细进度条：任何请求在跑就亮，点击后不会「没反应」 */
function ActivityBar() {
  const pending = usePendingActivity()
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (!pending) {
      setVisible(false)
      return undefined
    }
    // 150ms 内就完成的请求不闪，免得每次翻页都有一条残影
    const timer = setTimeout(() => setVisible(true), 150)
    return () => clearTimeout(timer)
  }, [pending])

  return <div className={`activity-bar${visible ? ' is-active' : ''}`} aria-hidden="true" />
}

/** MD3 提示条：按语义取容器色，不用阴影 */
function Notice({ kind = 'info', title, children, action }) {
  const tone = {
    info: ['var(--md-sys-color-secondary-container)', 'var(--md-sys-color-on-secondary-container)'],
    warn: ['var(--md-sys-color-tertiary-container)', 'var(--md-sys-color-on-tertiary-container)'],
    error: ['var(--md-sys-color-error-container)', 'var(--md-sys-color-on-error-container)'],
  }[kind]

  return (
    <div
      role={kind === 'error' ? 'alert' : 'status'}
      style={{
        background: tone[0],
        color: tone[1],
        borderRadius: 'var(--md-sys-shape-corner-medium)',
        padding: 16,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      {title && <strong className="md-typescale-title-small">{title}</strong>}
      <div className="md-typescale-body-medium">{children}</div>
      {action}
    </div>
  )
}

function SetupError({ error }) {
  return (
    <main className="page">
      <div className="stack">
        <h1 className="md-typescale-headline-small">数据库配置有问题</h1>
        <Notice kind="error">{String(error?.message || error)}</Notice>
        <div className="md-typescale-body-medium text-muted">
          检查项目根目录的 <code>.env</code>：
          <pre
            style={{
              margin: '8px 0 0',
              padding: 12,
              borderRadius: 'var(--md-sys-shape-corner-small)',
              background: 'var(--md-sys-color-surface-container)',
              whiteSpace: 'pre-wrap',
              overflowX: 'auto',
            }}
          >
{`VITE_DB_PROVIDER=postgrest
VITE_DB_URL=https://xxxx.supabase.co/rest/v1
VITE_DB_KEY=你的 anon key
VITE_AUTH=auto`}
          </pre>
          想先跑起来看看，把 <code>VITE_DB_PROVIDER</code> 设成 <code>local</code>，或删掉{' '}
          <code>VITE_DB_URL</code>（自动用本地模式）。
        </div>
      </div>
    </main>
  )
}

function Shell() {
  const app = useApp()
  const { route, navigate, replaceParams } = useHashRoute()
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const [handoffOpen, setHandoffOpen] = useState(false)

  // 站点有账号体系时，未登录一律先看登录页；示例页与邮件落地页放行
  const mustLogin = Boolean(app.cloudAvailable) && !app.session
  // 根地址（空 hash / `#/`）：未登录访客直接看公开落地页（与静态页同一份文案）；
  // 已登录用户与本地模式仍是原来的默认页（排行榜首页）
  const atRoot = route.path === ''
  const landing = atRoot && mustLogin
  // 本页实际渲染路径：落地页留空（page_view 记作 `#/`），已登录的根地址落默认页
  const path = atRoot && !mustLogin ? DEFAULT_ROUTE_PATH : route.path
  // 传给视图的路由：已登录访问根地址时等价于原来的 `#/leaderboard`
  const viewRoute = path === route.path ? route : { ...route, path }

  // 二级页面用顶栏返回箭头回到「刚才的一级页面」
  const lastPrimaryRef = useRef('arena')
  useEffect(() => {
    const id = primaryIdOf(path)
    if (isPrimaryId(id)) lastPrimaryRef.current = id
  }, [path])

  // 埋点：每次一级/二级页面变化记一次 page_view（含登录页、示例页与公开落地页 `#/`）
  useEffect(() => {
    track('page_view', { path: `#/${path}` })
  }, [path])

  // 换页面就收起技巧详情：否则弹窗会一直盖在新页面上（改成无按钮遮罩时更明显）
  useEffect(() => {
    app.openTechnique(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path])

  // 登录成功（含邮件验证回来）就离开登录页，别把人留在那张表单上
  useEffect(() => {
    if (!app.session) return
    if (path !== 'login' && path !== 'signup') return
    navigate(DEFAULT_ROUTE_PATH)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.session, path])

  const secondary = SECONDARY_PAGES[path]

  // 站点有账号体系时，未登录一律先看登录页；根地址（落地页）、示例页与邮件落地页放行
  useEffect(() => {
    if (!mustLogin) return
    if (atRoot || PUBLIC_PATHS.includes(route.path)) return
    navigate('login')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mustLogin, atRoot, route.path])

  // 注册前存在浏览器里的数据：登录后提示一次「要不要同步到云端」，同步完就不再提
  const [guestStats, setGuestStats] = useState(null)
  useEffect(() => {
    if (app.dbMode !== 'cloud' || !app.session) {
      setGuestStats(null)
      return undefined
    }
    let alive = true
    app
      .readGuestStats()
      .then((stats) => {
        if (alive) setGuestStats(stats)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.dbMode, app.session, app.version])

  const syncGuestData = async () => {
    try {
      const res = await app.migrateGuestData()
      app.toast(
        res.imported
          ? `已同步 ${res.techniques} 条技巧、${res.battles} 场对战到云端`
          : '本机没有可同步的数据',
      )
      setGuestStats({ techniques: 0, battles: 0 })
    } catch (err) {
      app.reportError(err, '同步本地数据失败')
    }
  }

  if (app.dbInitError || app.authError) {
    return (
      <div className="m3-shell">
        <ActivityBar />
        <SetupError error={app.dbInitError || app.authError} />
      </div>
    )
  }

  // 邮件链接落地页：注册确认 / 重置密码。必须排在登录墙前面——这时还没有会话
  if (route.path === 'verify') {
    return (
      <div className="m3-shell">
        <ActivityBar />
        <ResetPasswordView route={route} navigate={navigate} />
        <SnackbarHost toasts={app.toasts} />
      </div>
    )
  }

  // 未登录访客访问 `/`（空 hash 或 `#/`）：直接渲染公开落地页，不是登录页。
  // 内容与构建期注入 dist/index.html 的静态落地页同源（src/lib/landing-content.js），
  // 会执行 JS 的 Googlebot 看到的也是这份落地页，而不是登录表单。
  if (landing) {
    return (
      <div className="m3-shell">
        <ActivityBar />
        <LandingView />
        <SnackbarHost toasts={app.toasts} />
      </div>
    )
  }

  // 未登录访问其他页面一律先到登录页：示例页 #/demo 与邮件落地页 #/verify 例外
  if (mustLogin && !PUBLIC_PATHS.includes(path)) {
    return (
      <div className="m3-shell">
        <ActivityBar />
        <LoginView />
        <SnackbarHost toasts={app.toasts} />
      </div>
    )
  }

  // 登录 / 注册
  if (path === 'login' || path === 'signup') {
    return (
      <div className="m3-shell">
        <ActivityBar />
        <LoginView />
        <SnackbarHost toasts={app.toasts} />
      </div>
    )
  }

  const goLeaderboard = (tagIds) => navigate('leaderboard', { tags: tagIds.join(',') })
  const noDomain = app.domains && app.domains.filter((d) => d.isActive).length === 0

  return (
    <div className="m3-shell has-navbar">
      <ActivityBar />
      <header className="m3-app-bar">
        <div className="m3-app-bar__inner">
          {/* 二级页面：MD3 顶栏导航图标换成返回箭头，标题换成页面名 */}
          {secondary && (
            <IconButton
              icon="arrow_back"
              label="返回"
              onClick={() => navigate(primaryPathOf(lastPrimaryRef.current))}
            />
          )}

          <div className="m3-app-bar__brand">
            {!secondary && <span className="m3-app-bar__logo" aria-hidden="true" />}
            <span className="md-typescale-title-large">
              {secondary ? secondary.title : 'Skill Arena'}
            </span>
          </div>

          <div className="m3-app-bar__actions">
            {app.isGuest && app.cloudAvailable && !app.session && (
              <Button variant="text" onClick={() => navigate('login')}>
                登录
              </Button>
            )}
            <DomainSwitcher navigate={navigate} />
            <MenuButton
              iconOnly
              icon="more_vert"
              ariaLabel="更多"
              items={[
                APPEARANCE_ITEM,
                { id: 'agent-handoff', label: '交给你的 AI', icon: 'copy' },
                ...MORE_ITEMS.map((it) => ({ ...it, selected: path === it.id })),
                // 登出是低频破坏性操作：收进「更多」并给分隔线 + 错误色，避免顶栏误触
                ...(app.session
                  ? [
                      {
                        id: 'logout',
                        label: '退出登录',
                        supportingText: app.session.email,
                        icon: 'logout',
                        danger: true,
                        divider: true,
                      },
                    ]
                  : []),
              ]}
              onSelect={(id) => {
                if (id === 'appearance') setAppearanceOpen(true)
                else if (id === 'agent-handoff') setHandoffOpen(true)
                else if (id === 'logout') app.signOut()
                else navigate(id)
              }}
            />
          </div>
        </div>

        {!secondary && (
          <div className="m3-app-bar__tabs">
            <Tabs
              value={primaryIdOf(path)}
              items={PRIMARY_TABS}
              onChange={(id) => navigate(primaryPathOf(id))}
            />
          </div>
        )}
      </header>

      {/* key 绑路由：换页面时重放进入动画，靠 CSS 的 .page keyframes 完成 */}
      <main className="page" key={path}>
        <div className="stack">
          {app.isGuest && path !== 'history' && (
            <p className="md-typescale-body-small text-muted guest-note">数据只存本机</p>
          )}

          {/* 首次进站引导：默认库已建好（后端 RPC 建），这里只负责告诉他下一步做什么 */}
          <WelcomeGuide navigate={navigate} />

          {/*
            空工作区提醒。默认库已由 0013 自动建好，所以这里只在「库真的一个都没有」时出现
            （比如用户把库全归档了）。之前那条「有库但技巧读不出来」的兜底已删：
            新库本来就 0 技巧 / 0 标签，会把正常新手当成故障报警；真读失败会走 app.error。
          */}
          {app.dbMode === 'cloud' &&
            app.session &&
            guestStats &&
            (guestStats.techniques > 0 || guestStats.battles > 0) && (
            <Notice
              kind="info"
              title={`本机还有 ${
                guestStats.techniques > 0
                  ? `${guestStats.techniques} 条技巧`
                  : `${guestStats.battles} 场对战`
              }没同步`}
              action={
                <Button variant="tonal" icon="sync" onClick={syncGuestData}>
                  同步
                </Button>
              }
            />
          )}

          {app.error && (
            <Notice
              kind="error"
              title="数据没读出来"
              action={
                <div>
                  <Button variant="filled" onClick={app.reload}>
                    重试
                  </Button>
                </div>
              }
            >
              {String(app.error.message || app.error)}
            </Notice>
          )}

          {noDomain && !app.error && (
            <Notice
              kind="info"
              title="还没有知识库"
              action={
                <div>
                  <Button variant="filled" icon="add" onClick={() => navigate('domains')}>
                    新建
                  </Button>
                </div>
              }
            />
          )}

          {(path === 'arena' || path === 'leaderboard') && (
            <DuelView route={viewRoute} navigate={navigate} replaceParams={replaceParams} />
          )}
          {path === 'techniques' && (
            <TechniquesView route={viewRoute} navigate={navigate} goLeaderboard={goLeaderboard} />
          )}
          {path === 'scenarios' && (
            <ScenariosView navigate={navigate} goLeaderboard={goLeaderboard} />
          )}
          {path === 'review' && <ReviewView navigate={navigate} />}
          {path === 'anki' && <AnkiView navigate={navigate} />}
          {path === 'history' && <HistoryView route={viewRoute} navigate={navigate} />}
          {path === 'domains' && <DomainsView navigate={navigate} />}
          {path === 'demo' && <DemoView navigate={navigate} />}
          {path === 'plan' && <PlanView />}

          {/* 全局技巧详情：任何视图调 app.openTechnique(id) 打开 */}
          {app.detailId && (
            <TechniqueDetail
              id={app.detailId}
              onClose={() => app.openTechnique(null)}
              navigate={navigate}
            />
          )}
        </div>
      </main>

      {/* 移动端主导航：MD3 navigation bar（3–5 个目标），二级页面入口收进顶栏「更多」菜单 */}
      <nav className="m3-navbar" aria-label="主导航">
        {PRIMARY_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className="m3-navbar__item"
            aria-current={primaryIdOf(path) === tab.id ? 'page' : undefined}
            onClick={() => {
              if (primaryIdOf(path) !== tab.id) hapticFeedback('navigate')
              navigate(primaryPathOf(tab.id))
            }}
          >
            <span className="m3-navbar__indicator">
              <Icon name={tab.icon} size={24} />
              {tab.id === 'review' && app.reviewDue > 0 && (
                <span
                  className="m3-navbar__badge"
                  aria-label={`${app.reviewDue} 张待复习或待学习`}
                >
                  {app.reviewDue > 99 ? '99+' : app.reviewDue}
                </span>
              )}
            </span>
            <span className="m3-navbar__label">{tab.short}</span>
          </button>
        ))}
      </nav>

      <AppearanceDialog open={appearanceOpen} onClose={() => setAppearanceOpen(false)} />

      <AgentHandoffDialog
        open={handoffOpen}
        onClose={() => setHandoffOpen(false)}
        hasSession={Boolean(app.session)}
        getToken={app.getAgentToken}
      />

      <SnackbarHost toasts={app.toasts} />
    </div>
  )
}

export default function App() {
  return (
    <AppProvider>
      <Shell />
      {/* 构建版本水印：随每次 vite build 变化，核验线上是否真的部署 */}
      <span className="build-version" aria-hidden="true">
        {__BUILD_VERSION__}
      </span>
    </AppProvider>
  )
}
