/**
 * 站内复习（自建 SRS）
 * ---------------------------------------------------------------------------
 * 和记忆卡页的关系：
 *   · 卡片正面/背面仍然由 buildAnkiModel() 生成（同一份规则、同一份数据），
 *     所以冠军换人后，这里的答案自动就是新的；
 *   · 这个文件只负责「记忆状态」：FSRS 调度 + 每日配额 + 队列排序。
 *
 * 存 Supabase 的只有调度状态（review_cards）和评分流水（review_logs），
 * 换手机登录同一个库，进度接着走。
 */

import { createEmptyCard, fsrs, Rating, State } from 'ts-fsrs'

const CONFIG_PREFIX = 'skill-arena.review.config.'

/**
 * 最长间隔封顶 1 年。
 * ts-fsrs 默认 36500 天（≈100 年），连续答对六七次就会把卡推到几年后，
 * 等于事实上停止复习——这是「复习间隔太长」最直接的来源。
 */
const MAXIMUM_INTERVAL_DAYS = 365

/** 目标记忆率：FSRS 按这个保持率反推间隔，要求越高间隔越短、复习越勤 */
export const RETENTION_OPTIONS = [
  { value: 0.9, label: '宽松（记住 90%）' },
  { value: 0.93, label: '稳（记住 93%，推荐）' },
  { value: 0.95, label: '密（记住 95%，记得更牢）' },
]

/**
 * 学习步：只管「当天还没毕业」的卡，不影响毕业后的大间隔。
 * 当天多看几遍，能减少「第一次复习就忘」的比例。
 * 注意 ts-fsrs 只认 m / h / d 三种单位，写成 30s 会直接抛错。
 */
export const LEARNING_STEP_OPTIONS = [
  { value: 'standard', label: '标准（1 分 · 10 分）', steps: ['1m', '10m'], relearn: ['10m'] },
  {
    value: 'reinforced',
    label: '加强（1 分 · 5 分 · 15 分）',
    steps: ['1m', '5m', '15m'],
    relearn: ['5m', '15m'],
  },
  {
    value: 'deep',
    label: '深度（1 分 · 3 分 · 10 分 · 30 分）',
    steps: ['1m', '3m', '10m', '30m'],
    relearn: ['5m', '15m'],
  },
]

const learningStepPreset = (value) =>
  LEARNING_STEP_OPTIONS.find((opt) => opt.value === value) || LEARNING_STEP_OPTIONS[0]

/**
 * 调度器按配置缓存：配置不变就复用同一个 fsrs 实例，换档才重建。
 * 关掉随机抖动：同一个答案在按钮上显示的间隔必须稳定，否则用户会以为算错了。
 */
const schedulerCache = new Map()

function schedulerFor(config) {
  const cfg = normalizeReviewConfig(config)
  const cacheKey = `${cfg.requestRetention}|${cfg.learningSteps}`
  const cached = schedulerCache.get(cacheKey)
  if (cached) return cached
  const preset = learningStepPreset(cfg.learningSteps)
  const built = fsrs({
    request_retention: cfg.requestRetention,
    maximum_interval: MAXIMUM_INTERVAL_DAYS,
    enable_fuzz: false,
    learning_steps: preset.steps,
    relearning_steps: preset.relearn,
  })
  schedulerCache.set(cacheKey, built)
  return built
}

export const RATING_BUTTONS = [
  { value: Rating.Again, key: 'again', label: '重来', hint: '完全没想起来' },
  { value: Rating.Hard, key: 'hard', label: '困难', hint: '想起来了，很费劲' },
  { value: Rating.Good, key: 'good', label: '良好', hint: '正常想起来' },
  { value: Rating.Easy, key: 'easy', label: '简单', hint: '几乎不用想' },
]

/**
 * 「跳过」把这张卡推到几天后再出现。
 * 只改 due，不碰 stability / difficulty / state：跳过不是评分，
 * 不能让人拿跳过刷记忆参数，也不能让跳过变成「重新学一遍」。
 */
export const SKIP_DAY_OPTIONS = [1, 3, 7, 14, 30]

export const REVIEW_ORDER_OPTIONS = [
  { value: 'due', label: '先复习到期卡，再学新卡' },
  { value: 'new', label: '先学新卡，再复习' },
]

export const CONTENT_CHANGE_OPTIONS = [
  { value: 'resurface', label: '立刻再出现一次' },
  { value: 'keep', label: '按原计划再看' },
]

/** 什么都不配也能直接用 */
export function makeDefaultReviewConfig() {
  return {
    newPerDay: 10,
    reviewPerDay: 120,
    order: 'due',
    onContentChange: 'resurface',
    /** 记到 93% 就走下一次，比库默认的 90% 密一档 */
    requestRetention: 0.93,
    learningSteps: 'standard',
    /** 点「跳过」后这张卡多少天内不再出现 */
    skipDays: 1,
  }
}

export function normalizeReviewConfig(raw) {
  const base = makeDefaultReviewConfig()
  if (!raw || typeof raw !== 'object') return base
  const int = (v, fallback, min, max) => {
    const n = Math.round(Number(v))
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
  }
  const oneOf = (v, list, fallback) => (list.includes(v) ? v : fallback)
  const retention = () => {
    const n = Number(raw.requestRetention)
    return RETENTION_OPTIONS.some((opt) => opt.value === n) ? n : base.requestRetention
  }
  return {
    newPerDay: int(raw.newPerDay, base.newPerDay, 0, 999),
    reviewPerDay: int(raw.reviewPerDay, base.reviewPerDay, 1, 9999),
    order: oneOf(raw.order, ['due', 'new'], base.order),
    onContentChange: oneOf(raw.onContentChange, ['resurface', 'keep'], base.onContentChange),
    requestRetention: retention(),
    learningSteps: oneOf(
      raw.learningSteps,
      LEARNING_STEP_OPTIONS.map((opt) => opt.value),
      base.learningSteps,
    ),
    skipDays: int(raw.skipDays, base.skipDays, 1, 90),
  }
}

export function loadReviewConfig(domainId) {
  if (!domainId) return makeDefaultReviewConfig()
  try {
    const raw = window.localStorage.getItem(`${CONFIG_PREFIX}${domainId}`)
    return normalizeReviewConfig(raw ? JSON.parse(raw) : null)
  } catch {
    return makeDefaultReviewConfig()
  }
}

export function saveReviewConfig(domainId, config) {
  if (!domainId) return
  try {
    window.localStorage.setItem(`${CONFIG_PREFIX}${domainId}`, JSON.stringify(config))
  } catch {
    /* 隐私模式：只在本次会话生效 */
  }
}

// ---------------------------------------------------------------- FSRS 映射

export function fsrsCardFromRow(row) {
  if (!row) return null
  return {
    due: new Date(row.due),
    stability: Number(row.stability) || 0,
    difficulty: Number(row.difficulty) || 0,
    elapsed_days: Number(row.elapsed_days) || 0,
    scheduled_days: Number(row.scheduled_days) || 0,
    learning_steps: Number(row.learning_steps) || 0,
    reps: Number(row.reps) || 0,
    lapses: Number(row.lapses) || 0,
    state: Number(row.state) || State.New,
    last_review: row.last_review ? new Date(row.last_review) : undefined,
  }
}

const iso = (value) => (value ? new Date(value).toISOString() : null)

/** 四档评分各自会把这张卡推到什么时候（按钮上的小字） */
export function previewIntervals(item, config = null, now = new Date()) {
  const scheduler = schedulerFor(config)
  const card = item?.row ? fsrsCardFromRow(item.row) : createEmptyCard(now)
  const record = scheduler.repeat(card, now)
  return RATING_BUTTONS.map((btn) => {
    const next = record[btn.value]?.card
    return { ...btn, due: next?.due || null, interval: next ? formatDelay(next.due - now) : '' }
  })
}

/** 评分：返回 FSRS 算出的下一张卡 + 一条可写库的流水 */
export function rateReviewCard(item, rating, config = null, now = new Date()) {
  const scheduler = schedulerFor(config)
  const current = item?.row ? fsrsCardFromRow(item.row) : createEmptyCard(now)
  const result = scheduler.next(current, now, rating)
  return {
    current,
    next: result.card,
    log: result.log,
    /** 学习步内的卡（如 10 分钟后再来）：本轮会话里值得再出现一次 */
    relearnSoon:
      (result.card.state === State.Learning || result.card.state === State.Relearning) &&
      result.card.due - now <= 60 * 60 * 1000,
  }
}

/** 写库的行（驼峰 → 数据库列名在 provider 里统一处理） */
export function reviewRowFromResult({ item, next, rating, now = new Date() }) {
  return {
    cardKey: item.key,
    kind: item.card?.kind || 'scenario',
    front: item.card?.front || '',
    back: item.card?.back || '',
    sig: item.card?.sig || null,
    due: iso(next.due),
    stability: next.stability,
    difficulty: next.difficulty,
    elapsedDays: next.elapsed_days || 0,
    scheduledDays: next.scheduled_days || 0,
    learningSteps: next.learning_steps || 0,
    reps: next.reps,
    lapses: next.lapses,
    state: next.state,
    lastReview: iso(next.last_review || now),
    lastRating: rating,
  }
}

export function reviewLogFromResult({ item, result, rating, now = new Date() }) {
  return {
    cardKey: item.key,
    rating,
    state: result.current?.state ?? State.New,
    due: iso(result.next.due),
    stability: result.next.stability,
    difficulty: result.next.difficulty,
    scheduledDays: result.next.scheduled_days || 0,
    elapsedDays: result.current?.elapsed_days || 0,
    reviewedAt: iso(now),
  }
}

// ---------------------------------------------------------------- 跳过

/**
 * 跳过一张卡：只把 due 推到 now + skipDays，其余调度状态原样带回。
 * · 已学过的卡：stability / difficulty / state / reps 全不动，回来时按原记忆强度继续，
 *   不会因为「今天不想看」被当成遗忘重新学；
 * · 没学过的新卡：就地落一行 state=New 的进度，下次建队列时它算「未到期」而不是「新卡」，
 *   所以不会立刻又被抽出来。
 * 跳过不写 review_logs：流水只记真实评分，否则准确率会被跳过污染。
 */
export function skipReviewCard(item, config = null, now = new Date()) {
  const cfg = normalizeReviewConfig(config)
  const days = cfg.skipDays
  const base = item?.row ? fsrsCardFromRow(item.row) : createEmptyCard(now)
  const due = new Date(now.getTime() + days * 86400000)
  return {
    days,
    due,
    row: {
      cardKey: item.key,
      kind: item.card?.kind || 'scenario',
      front: item.card?.front || '',
      back: item.card?.back || '',
      sig: item.card?.sig || null,
      due: iso(due),
      stability: base.stability,
      difficulty: base.difficulty,
      elapsedDays: base.elapsed_days || 0,
      scheduledDays: base.scheduled_days || 0,
      learningSteps: base.learning_steps || 0,
      reps: base.reps || 0,
      lapses: base.lapses || 0,
      state: base.state ?? State.New,
      /** 跳过不算复习：last_review 保持原值，评分时才更新 */
      lastReview: item?.row?.last_review || null,
      lastRating: item?.row?.last_rating ?? null,
    },
  }
}

// ---------------------------------------------------------------- 队列

const startOfDay = (date) => {
  const d = new Date(date)
  d.setHours(0, 0, 0, 0)
  return d
}

/** 1 分钟 / 3 小时 / 12 天 / 4 个月 / 2 年 */
export function formatDelay(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000))
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days} 天`
  const months = Math.round(days / 30)
  if (months < 12) return `${months} 个月`
  return `${Math.round(days / 365)} 年`
}

/** 卡片排序：由记忆卡页的同一套 kind 顺序来，场景卡优先 */
const KIND_ORDER = { scenario: 0, contrast: 1, technique: 2, history: 3, retired: 4 }

/**
 * 今日队列。
 * @param {Array}  cards   buildAnkiModel().cards（内容每次现算）
 * @param {Array}  rows    review_cards 行
 * @param {Array}  logs    最近几天的 review_logs 行（含今天即可）
 * @param {object} config  review 配置
 * @param {number} includeLater 额外塞进来多少张「还没到期」的卡（提前复习）
 */
export function buildReviewPlan({
  cards = [],
  rows = [],
  logs = [],
  config,
  now = new Date(),
  includeLater = 0,
  ignoreQuota = false,
} = {}) {
  const cfg = normalizeReviewConfig(config)
  const rowByKey = new Map((rows || []).map((row) => [row.card_key, row]))
  const dayStart = startOfDay(now)

  const introducedToday = (rows || []).filter(
    (row) => row.first_seen && new Date(row.first_seen) >= dayStart,
  ).length
  const reviewedToday = new Set(
    (logs || [])
      .filter((log) => log.reviewed_at && new Date(log.reviewed_at) >= dayStart)
      .map((log) => log.card_key),
  ).size

  const newLeft = ignoreQuota
    ? Number.POSITIVE_INFINITY
    : Math.max(0, cfg.newPerDay - introducedToday)
  const reviewLeft = ignoreQuota
    ? Number.POSITIVE_INFINITY
    : Math.max(0, cfg.reviewPerDay - reviewedToday)

  const updated = []
  const due = []
  const fresh = []
  const later = []
  const cardKeys = new Set()

  for (const card of cards || []) {
    if (!card?.key) continue
    cardKeys.add(card.key)
    const row = rowByKey.get(card.key) || null

    if (!row) {
      fresh.push({ key: card.key, card, row: null, status: 'new' })
      continue
    }

    // 内容指纹变了：冠军换人 / 做法改了 / 新开了卡型
    const changed = Boolean(row.sig && card.sig && row.sig !== card.sig)
    if (changed && cfg.onContentChange === 'resurface') {
      updated.push({ key: card.key, card, row, status: 'updated' })
      continue
    }

    const dueAt = new Date(row.due)
    const item = { key: card.key, card, row, status: 'due', dueAt }
    if (Number.isNaN(dueAt.getTime()) || dueAt <= now) due.push(item)
    else later.push({ ...item, status: 'later' })
  }

  const byLabel = (a, b) =>
    (KIND_ORDER[a.card.kind] ?? 9) - (KIND_ORDER[b.card.kind] ?? 9) ||
    String(a.card.sceneLabel || '').localeCompare(String(b.card.sceneLabel || ''), 'zh-Hans-CN')

  updated.sort(byLabel)
  due.sort((a, b) => a.dueAt - b.dueAt)
  fresh.sort(byLabel)
  later.sort((a, b) => a.dueAt - b.dueAt)

  const reviewPool = [...updated, ...due]
  const ready = reviewPool.slice(0, reviewLeft)
  const freshReady = fresh.slice(0, newLeft)
  const head = cfg.order === 'new' ? [...freshReady, ...ready] : [...ready, ...freshReady]

  // 提前复习只挑「至少 1 小时后才到期」的卡：刚评分的卡在 10 分钟学习步里，
  // 立刻塞回队列会让人以为自己的评分没生效
  const aheadPool = later.filter((item) => item.dueAt - now > 60 * 60 * 1000)
  const ahead = includeLater > 0 ? aheadPool.slice(0, includeLater) : []
  const queue = [...head, ...ahead]

  const orphan = (rows || []).filter((row) => !cardKeys.has(row.card_key)).length

  return {
    queue,
    counts: {
      /** 今天还能看多少张 */
      readyTotal: head.length,
      due: due.length,
      updated: updated.length,
      newTotal: fresh.length,
      newLeft: Math.min(fresh.length, newLeft),
      later: later.length,
      reviewedToday,
      introducedToday,
      /** 超出今日配额被挡住的卡 */
      quotaHidden: reviewPool.length - ready.length + (fresh.length - freshReady.length),
      /** 库里有进度、但当前出卡规则已经不出的卡（场景掉出门槛等） */
      orphan,
      totalCards: (cards || []).length,
    },
  }
}
