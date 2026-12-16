/**
 * 全局状态：数据库客户端 + 基础数据（标签 / 技巧 / 组合关系 / 场景清单）+ 提示条。
 * 刻意保持极简：没有引入状态管理库，一个 context 装下所有共享数据。
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { createDb, getAuthError, getAuthSession } from '../db/index.js'
import { describeDbError, setAuthEnabled } from '../db/errors.js'
import { buildAnkiModel, loadConfig } from './anki.js'
import { buildReviewPlan, loadReviewConfig } from './review.js'

const AppContext = createContext(null)

/**
 * 多知识库：当前域 id 存模块级变量 + localStorage。
 * provider 每次请求都会调 getDomainId()，所以切域只要改这个变量，无需重建 db。
 */
const DOMAIN_LS_KEY = 'skill-arena.domain'
let currentDomainId = null
try {
  currentDomainId = window.localStorage.getItem(DOMAIN_LS_KEY) || null
} catch {
  /* 无 localStorage（隐私模式）就只在会话内记住 */
}

function persistDomain(id) {
  currentDomainId = id
  try {
    if (id) window.localStorage.setItem(DOMAIN_LS_KEY, id)
    else window.localStorage.removeItem(DOMAIN_LS_KEY)
  } catch {
    /* 忽略存储失败 */
  }
}

let dbInstance = null
let dbInitError = null
try {
  dbInstance = createDb({ getDomainId: () => currentDomainId })
} catch (err) {
  dbInitError = err
}

/** 认证会话单例（本地模式 / 没配认证地址时为 null，此时不做登录墙） */
const authSession = (() => {
  try {
    return getAuthSession()
  } catch (err) {
    dbInitError = dbInitError || err
    return null
  }
})()

const requiresAuth = Boolean(dbInstance?.requiresAuth)
// 让错误提示知道现在是登录墙模式：401 的含义从「key 配错」变成「登录过期」
setAuthEnabled(requiresAuth)

export function AppProvider({ children }) {
  const [version, setVersion] = useState(0)
  /** 从 localStorage 同步恢复，避免刷新页面时闪一下登录页 */
  const [session, setSession] = useState(() => (authSession ? authSession.restore() : null))
  const [base, setBase] = useState({
    loading: true,
    error: null,
    tags: [],
    techniques: [],
    parts: [],
    scenarioStats: [],
    techScenarioTags: new Map(),
    techScenarios: new Map(),
    excludedCombos: [],
    pairFlags: [],
  })
  const [toasts, setToasts] = useState([])
  /** 今日待复习 + 待学习卡数，底部导航「复习」徽标用 */
  const [reviewDue, setReviewDue] = useState(0)
  const [reviewTick, setReviewTick] = useState(0)

  // ---------------------------------------------------------------- 知识库状态
  const [domains, setDomains] = useState(null) // null = 未加载过
  const [domainId, setDomainId] = useState(currentDomainId)
  /** 首次进站引导：{ domainId, domainName, needs } —— null 表示这个部署没有这套机制 */
  const [onboarding, setOnboarding] = useState(null)

  const bump = useCallback(() => setVersion((v) => v + 1), [])
  /** 复习进度写完单独通知徽标重算，避免为了一个数字触发全量 reload */
  const bumpReview = useCallback(() => setReviewTick((v) => v + 1), [])

  /** 乐观更新：把写库返回的新行立即合并进本地列表，不等后台 reload（否则 4~8s 内界面还是旧值，像"没保存"） */
  const mergeTechnique = useCallback((row) => {
    if (!row?.id) return
    setBase((s) => {
      const exists = s.techniques.some((t) => t.id === row.id)
      return {
        ...s,
        techniques: exists
          ? s.techniques.map((t) => (t.id === row.id ? row : t))
          : [row, ...s.techniques],
      }
    })
  }, [])

  /** MD3 snackbar 规范：常规 4s，含错误信息 10s */
  const toast = useCallback((message, kind = 'info') => {
    const id = Math.random().toString(36).slice(2)
    setToasts((list) => [...list, { id, message, kind }])
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), kind === 'error' ? 10000 : 4000)
  }, [])

  const reload = useCallback(async () => {
    if (!dbInstance) return
    setBase((s) => ({ ...s, loading: true, error: null }))
    try {
      const [tags, techniques, parts, scenarioStats, ratingScenarios, excludedCombos, pairFlags] = await Promise.all([
        dbInstance.tags.list(),
        dbInstance.techniques.list(),
        dbInstance.techniques.parts(),
        dbInstance.scenarios.stats(),
        dbInstance.ratings.scenarios(),
        dbInstance.excludedCombos.list(),
        dbInstance.pairFlags.list(),
      ])
      // 技巧 → 场景标签集合（搜索「实战来源」）+ 技巧 → 场景组合列表（卡片「打过」：场次/胜负，battles 降序）
      const techScenarioTags = new Map()
      const techScenarios = new Map()
      for (const { techniqueId, scenarioKey, battles = 0, wins = 0, losses = 0 } of ratingScenarios) {
        if (!techScenarioTags.has(techniqueId)) techScenarioTags.set(techniqueId, new Set())
        const set = techScenarioTags.get(techniqueId)
        for (const id of String(scenarioKey || '').split('+')) {
          if (id) set.add(id)
        }
        if (!techScenarios.has(techniqueId)) techScenarios.set(techniqueId, [])
        techScenarios.get(techniqueId).push({ key: scenarioKey, battles, wins, losses })
      }
      for (const list of techScenarios.values()) {
        list.sort((a, b) => b.battles - a.battles || b.wins - a.wins)
      }
      setBase({ loading: false, error: null, tags, techniques, parts, scenarioStats, techScenarioTags, techScenarios, excludedCombos, pairFlags })
    } catch (err) {
      setBase((s) => ({ ...s, loading: false, error: err }))
    }
  }, [])

  /** 会话变化：登录后拉数据；退出 / 过期清空界面数据（别让上一个会话的数据留在屏幕上） */
  useEffect(() => {
    if (!authSession) return undefined
    return authSession.subscribe((next, event) => {
      setSession(next)
      if (event?.type === 'signed-in') reload()
      if (event?.type === 'signed-out' || event?.type === 'expired') {
        setBase({ loading: false, error: null, tags: [], techniques: [], parts: [], scenarioStats: [], techScenarioTags: new Map(), techScenarios: new Map(), excludedCombos: [], pairFlags: [] })
        if (event.type === 'expired') toast('登录状态已失效，请重新登录', 'error')
      }
    })
  }, [reload, toast])

  const needsLogin = requiresAuth && !session

  useEffect(() => {
    // 没登录就别去请求数据了：只会拿到一堆 401
    if (needsLogin) {
      setBase((s) => ({ ...s, loading: false, error: null }))
      return
    }
    // 多知识库：必须等当前域解析完成才能拉基础数据，
    // 否则 domainId 为 null 时 provider 不带过滤 → 拉回所有域的标签（跨域污染）
    if (domains === null) return
    reload()
  }, [reload, version, needsLogin, domains])

  const signIn = useCallback(async (email, password, captchaToken) => {
    if (!authSession) throw new Error('当前没有开启登录（本地模式不需要登录）')
    return authSession.signIn(email, password, captchaToken)
  }, [])

  const signUp = useCallback(async (email, password, inviteCode, captchaToken) => {
    if (!authSession) throw new Error('当前没有开启登录（本地模式不需要注册）')
    return authSession.signUp(email, password, inviteCode, captchaToken)
  }, [])

  const requestPasswordReset = useCallback(async (email, captchaToken) => {
    if (!authSession) throw new Error('当前没有开启登录（本地模式不需要找回密码）')
    return authSession.requestPasswordReset(email, captchaToken)
  }, [])

  const resendConfirm = useCallback(async (email, captchaToken) => {
    if (!authSession) throw new Error('当前没有开启登录（本地模式不需要重发邮件）')
    return authSession.resendConfirmation(email, captchaToken)
  }, [])

  const verifyToken = useCallback(async (tokenHash, type) => {
    if (!authSession) throw new Error('当前没有开启登录（本地模式不需要验证邮件）')
    return authSession.verifyToken(tokenHash, type)
  }, [])

  const updatePassword = useCallback(async (password) => {
    if (!authSession) throw new Error('当前没有开启登录（本地模式没有密码）')
    return authSession.updatePassword(password)
  }, [])

  const signOut = useCallback(async () => {
    if (!authSession) return
    await authSession.signOut()
  }, [])

  const tagsById = useMemo(() => new Map(base.tags.map((t) => [t.id, t])), [base.tags])
  const techniquesById = useMemo(
    () => new Map(base.techniques.map((t) => [t.id, t])),
    [base.techniques],
  )

  const [detailId, setDetailId] = useState(null) // 全局技巧详情弹窗

  // ---------------------------------------------------------------- 知识库逻辑
  /** 拉域列表；首次进入时若 localStorage 里的域已不存在（被删/归档），自动回退到第一个活跃域 */
  const reloadDomains = useCallback(async () => {
    if (!dbInstance) return []
    const list = await dbInstance.domains.list()
    setDomains(list)
    const active = list.filter((d) => d.isActive)
    if (!currentDomainId || !active.some((d) => d.id === currentDomainId)) {
      persistDomain(active[0]?.id || null)
      setDomainId(currentDomainId)
    }
    return list
  }, [])

  /** 切换知识库：持久化 + 清空当前域数据 + 重新拉取 */
  const switchDomain = useCallback(
    (id) => {
      if (id === currentDomainId) return
      persistDomain(id)
      setDomainId(id)
      setBase({
        loading: true,
        error: null,
        tags: [],
        techniques: [],
        parts: [],
        scenarioStats: [],
        techScenarioTags: new Map(),
        techScenarios: new Map(),
        excludedCombos: [],
        pairFlags: [],
      })
      bump()
    },
    [bump],
  )

  /** 关掉首次引导：先本地收起（点了就该消失），再落后端标记 */
  const finishOnboarding = useCallback(async () => {
    setOnboarding((o) => (o ? { ...o, needs: false } : o))
    try {
      await dbInstance?.account?.finishOnboarding?.()
    } catch {
      /* 后端失败也不该把引导又弹回来 */
    }
  }, [])

  /** 登录后/启动时先解析域，再拉域内基础数据 */
  useEffect(() => {
    if (needsLogin) return
    let cancelled = false
    ;(async () => {
      try {
        // 先补默认库：新账号邮箱一确认就由触发器建好，这里同时兑现存量账号与漏网情况
        const seed = await dbInstance?.account?.ensureDefaultDomain?.()
        if (!cancelled && seed?.domain_id) {
          setOnboarding({
            domainId: seed.domain_id,
            domainName: seed.domain_name,
            needs: Boolean(seed.needs_onboarding),
          })
        }
        await reloadDomains()
        if (!cancelled) bump() // 域就绪后触发基础数据加载（reload effect 等 domains 就绪才拉）
      } catch (err) {
        if (!cancelled) toast(describeDbError(err, '知识库列表加载失败'), 'error')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [needsLogin, reloadDomains, bump, session, toast])

  /**
   * 复习徽标：按「今日队列」算，规则与复习页完全一致
   * （同一份 buildAnkiModel + buildReviewPlan，scope=all）。
   * 只取数量和模型，不写卡片内容，失败就静默归零，不打扰主流程。
   */
  useEffect(() => {
    if (!dbInstance?.review || needsLogin || !domainId || domains === null || base.loading) {
      setReviewDue(0)
      return undefined
    }
    let cancelled = false
    ;(async () => {
      const domain = (domains || []).find((d) => d.id === domainId) || null
      const since = new Date(Date.now() - 7 * 86400000).toISOString()
      const [leaderboardRows, rows, logs] = await Promise.all([
        dbInstance.leaderboardAll(),
        dbInstance.review.cards(),
        dbInstance.review.logs({ since }),
      ])
      if (cancelled) return
      const model = buildAnkiModel({
        domain,
        config: { ...loadConfig(domainId, domain?.name || ''), scope: 'all' },
        scenarioStats: base.scenarioStats,
        leaderboardRows: leaderboardRows || [],
        techniques: base.techniques,
        parts: base.parts,
        techniquesById,
        tagsById,
        snapshot: null,
      })
      const plan = buildReviewPlan({
        cards: model.cards,
        rows: rows || [],
        logs: logs || [],
        config: loadReviewConfig(domainId),
      })
      if (!cancelled) setReviewDue(plan.queue.length)
    })().catch(() => {
      if (!cancelled) setReviewDue(0)
    })
    return () => {
      cancelled = true
    }
  }, [reviewTick, version, domainId, domains, base, techniquesById, tagsById, needsLogin])

  const value = useMemo(
    () => ({
      db: dbInstance,
      dbInitError,
      version,
      bump,
      reviewDue,
      bumpReview,
      reload,
      mergeTechnique,
      toast,
      toasts,
      tagsById,
      techniquesById,
      detailId,
      openTechnique: setDetailId,
      // ------------------------------------------------------------ 知识库
      domains,
      domainId,
      currentDomain: (domains || []).find((d) => d.id === domainId) || null,
      switchDomain,
      reloadDomains,
      onboarding,
      finishOnboarding,
      // ------------------------------------------------------------ 认证
      requiresAuth,
      authError: getAuthError(),
      authBase: authSession?.base || '',
      session,
      signIn,
      signUp,
      requestPasswordReset,
      resendConfirm,
      verifyToken,
      updatePassword,
      signOut,
      ...base,
      /** 统一的错误提示（把数据库错误翻译成人话） */
      reportError(err, context) {
        console.error(err)
        toast(describeDbError(err, context), 'error')
      },
    }),
    [version, bump, reviewDue, bumpReview, reload, mergeTechnique, toast, toasts, tagsById, techniquesById, detailId, base, session, signIn, signUp, requestPasswordReset, resendConfirm, verifyToken, updatePassword, signOut, domains, domainId, switchDomain, reloadDomains, onboarding, finishOnboarding],
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useApp() {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp 必须在 AppProvider 里使用')
  return ctx
}

/**
 * 简单的异步取数 hook。
 * deps 里通常要带上 useApp().version，这样任何写操作之后其他页面会自动刷新。
 * fn 存在 ref 里，所以不会因为每次渲染新建函数而重复请求。
 */
export function useAsync(fn, deps = []) {
  const [state, setState] = useState({ loading: true, error: null, data: null })
  const [tick, _setTick] = useState(0)
  const fnRef = useRef(fn)
  // eslint-disable-next-line react-hooks/refs -- 「最新 fn」惯用法：ref 里始终指向最新回调，避免重复请求
  fnRef.current = fn
  // 请求序号：丢弃过期响应。否则「先发的慢请求」可能覆盖「后发的快请求」的结果
  // （例如场景还没选好时发的空请求，回来晚了会把真正的统计结果冲掉）
  const seqRef = useRef(0)

  const run = useCallback(async () => {
    const seq = ++seqRef.current
    setState((s) => ({ ...s, loading: true, error: null }))
    try {
      const data = await fnRef.current()
      if (seq !== seqRef.current) return null
      setState({ loading: false, error: null, data })
      return data
    } catch (err) {
      if (seq !== seqRef.current) return null
      setState({ loading: false, error: err, data: null })
      return null
    }
  }, [])

  useEffect(() => {
    run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, tick, ...deps])

  return {
    ...state,
    reload: run,
    setData: (data) => setState((s) => ({ ...s, data })),
  }
}