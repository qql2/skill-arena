/**
 * 复习（站内 SRS）
 * ---------------------------------------------------------------------------
 * 正面永远是情境，翻面看当前冠军 + 为什么 + 怎么做。
 * 内容每次按最新数据现算（冠军换人自动生效），只有 FSRS 记忆状态写进 Supabase，
 * 所以换手机登录同一个账号，进度接着走。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { useApp, useAsync } from '../lib/store.jsx'
import {
  Button,
  Card,
  Dialog,
  Empty,
  IconButton,
  Loading,
  Select,
} from '../ui/index.jsx'
import { KIND_LABELS, buildAnkiModel, loadConfig } from '../lib/anki.js'
import {
  CONTENT_CHANGE_OPTIONS,
  LEARNING_STEP_OPTIONS,
  RETENTION_OPTIONS,
  REVIEW_ORDER_OPTIONS,
  SKIP_DAY_OPTIONS,
  buildReviewPlan,
  loadReviewConfig,
  makeDefaultReviewConfig,
  previewIntervals,
  rateReviewCard,
  reviewLogFromResult,
  reviewRowFromResult,
  saveReviewConfig,
  skipReviewCard,
} from '../lib/review.js'
import { classNames } from '../lib/format.js'
import { loadScenarioCovers, resolveScenarioArtwork } from '../lib/illustration.js'

const NEW_PER_DAY = [0, 5, 10, 20, 30].map((n) => ({
  value: String(n),
  label: n === 0 ? '不学新卡' : `${n} 张`,
}))
const REVIEW_PER_DAY = [60, 120, 200, 400].map((n) => ({ value: String(n), label: `${n} 张` }))
const RETENTION_CHOICES = RETENTION_OPTIONS.map((opt) => ({
  value: String(opt.value),
  label: opt.label,
}))
const LEARNING_STEP_CHOICES = LEARNING_STEP_OPTIONS.map((opt) => ({
  value: opt.value,
  label: opt.label,
}))
const SKIP_DAY_CHOICES = SKIP_DAY_OPTIONS.map((n) => ({ value: String(n), label: `${n} 天` }))

/** camelCase 的写库 payload → 队列里用的 snake_case 行（与 DB 行同形） */
const asDbRow = (row) => ({
  card_key: row.cardKey,
  kind: row.kind,
  front: row.front,
  back: row.back,
  sig: row.sig,
  due: row.due,
  stability: row.stability,
  difficulty: row.difficulty,
  elapsed_days: row.elapsedDays,
  scheduled_days: row.scheduledDays,
  learning_steps: row.learningSteps,
  reps: row.reps,
  lapses: row.lapses,
  state: row.state,
  last_review: row.lastReview,
  last_rating: row.lastRating,
})

function Stat({ value, label, tone }) {
  return (
    <div className={classNames('review-stat', tone && `review-stat--${tone}`)}>
      <span className="review-stat__value">{value}</span>
      <span className="review-stat__label">{label}</span>
    </div>
  )
}

export default function ReviewView({ navigate }) {
  const app = useApp()
  const domainName = app.currentDomain?.name || ''

  const [config, setConfig] = useState(() => loadReviewConfig(app.domainId))
  const [showSettings, setShowSettings] = useState(false)
  const [queue, setQueue] = useState(null)
  const [pos, setPos] = useState(0)
  const [flipped, setFlipped] = useState(false)
  const [busy, setBusy] = useState(false)
  const [session, setSession] = useState({ answered: 0, again: 0, skipped: 0 })
  const [refreshKey, setRefreshKey] = useState(0)
  const cardRef = useRef(null)

  // 卡型 / 门槛 / 唯一答案规则沿用「记忆卡」页：只认这一份配置，避免两页答案不一致
  const ankiConfig = useMemo(
    () => ({ ...loadConfig(app.domainId, domainName), scope: 'all' }),
    [app.domainId, domainName],
  )

  const board = useAsync(
    () => (app.db ? app.db.leaderboardAll() : []),
    [app.version, app.domainId, refreshKey],
  )

  const reviewData = useAsync(
    async () => {
      if (!app.db) return { rows: [], logs: [] }
      const since = new Date(Date.now() - 7 * 86400000).toISOString()
      const [rows, logs] = await Promise.all([
        app.db.review.cards(),
        app.db.review.logs({ since }),
      ])
      return { rows: rows || [], logs: logs || [] }
    },
    [app.domainId, app.version, refreshKey],
  )

  // 切知识库：队列和配置都是按域的，不能把 A 库的进度带过去
  useEffect(() => {
    setConfig(loadReviewConfig(app.domainId))
    setQueue(null)
    setPos(0)
    setFlipped(false)
    setSession({ answered: 0, again: 0, skipped: 0 })
  }, [app.domainId])

  const model = useMemo(
    () =>
      buildAnkiModel({
        domain: app.currentDomain,
        config: ankiConfig,
        scenarioStats: app.scenarioStats,
        leaderboardRows: board.data || [],
        techniques: app.techniques,
        parts: app.parts,
        techniquesById: app.techniquesById,
        tagsById: app.tagsById,
        snapshot: null,
      }),
    [
      app.currentDomain,
      ankiConfig,
      app.scenarioStats,
      board.data,
      app.techniques,
      app.parts,
      app.techniquesById,
      app.tagsById,
    ],
  )

  const rows = useMemo(() => reviewData.data?.rows || [], [reviewData.data])
  const logs = useMemo(() => reviewData.data?.logs || [], [reviewData.data])

  const plan = useMemo(
    () => buildReviewPlan({ cards: model.cards, rows, logs, config }),
    [model, rows, logs, config],
  )

  // 会话只在「还没开始」时按当前数据组一次队列；复习过程中不重排，免得刚看的卡又跳回来
  useEffect(() => {
    if (queue !== null) return
    // 必须等基础数据（技巧/场景）也加载完再组队列：
    // 只等排行榜会组出一个空队列，之后界面就停在「今天没有到期卡」。
    if (app.loading || !reviewData.data || board.loading) return
    setQueue(plan.queue)
    setPos(0)
    setFlipped(false)
  }, [queue, plan.queue, reviewData.data, board.loading, app.loading])

  const current = queue && pos < queue.length ? queue[pos] : null

  // 场景横幅：复习时先看「这是哪个情境」，图源与场景页 banner 同一条回退链。
  // 每次换卡重读一次封面表：用户在场景页改过封面，切回来就能看到。
  const currentSceneKey = current?.card?.sceneKey || ''
  const artwork = useMemo(() => {
    if (!currentSceneKey) return null
    return resolveScenarioArtwork(
      String(currentSceneKey).split('+').filter(Boolean),
      loadScenarioCovers(),
      app.domainId,
    )
  }, [currentSceneKey, app.domainId])

  // 换到下一张时回到卡片顶部：背面很长时评分按钮可能在屏幕外，不滚上去会以为卡住了
  useEffect(() => {
    if (!current) return
    cardRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos])
  const previews = useMemo(
    () => (current && flipped ? previewIntervals(current, config) : []),
    [current, flipped, config],
  )

  const rate = async (rating) => {
    if (!current || busy || !app.db) return
    setBusy(true)
    const result = rateReviewCard(current, rating, config)
    const payload = reviewRowFromResult({ item: current, next: result.next, rating })
    const logPayload = reviewLogFromResult({ item: current, result, rating })

    let saved
    try {
      saved = await app.db.review.saveCard(payload)
    } catch (err) {
      setBusy(false)
      app.toast(`进度没存上：${err?.message || err}`, 'error')
      return
    }
    try {
      await app.db.review.log(logPayload)
    } catch {
      /* 统计流水失败不影响复习本身 */
    }

    const dbRow = saved && saved.card_key ? saved : asDbRow(payload)
    reviewData.setData({
      rows: [...rows.filter((r) => r.card_key !== dbRow.card_key), dbRow],
      logs: [
        {
          card_key: logPayload.cardKey,
          rating: logPayload.rating,
          state: logPayload.state,
          reviewed_at: logPayload.reviewedAt,
        },
        ...logs,
      ],
    })

    setQueue((prev) => {
      const next = prev.slice()
      next[pos] = { ...current, row: dbRow, status: 'due' }
      // 学习步内的卡（10 分钟后再来）：本轮会话尾部再出现一次，最多补两次
      if (result.relearnSoon && (current.requeue || 0) < 2) {
        next.push({ ...current, row: dbRow, status: 'learning', requeue: (current.requeue || 0) + 1 })
      }
      return next
    })
    setPos((p) => p + 1)
    setFlipped(false)
    setSession((s) => ({ answered: s.answered + 1, again: s.again + (rating === 1 ? 1 : 0) }))
    setBusy(false)
    app.bumpReview?.()
  }

  // 跳过：这张卡推后 skipDays 天再出现，不做评分、不写流水
  const skip = async () => {
    if (!current || busy || !app.db) return
    setBusy(true)
    const result = skipReviewCard(current, config)
    let saved
    try {
      saved = await app.db.review.saveCard(result.row)
    } catch (err) {
      setBusy(false)
      app.toast(`跳过没存上：${err?.message || err}`, 'error')
      return
    }
    const dbRow = saved && saved.card_key ? saved : asDbRow(result.row)
    reviewData.setData({
      rows: [...rows.filter((r) => r.card_key !== dbRow.card_key), dbRow],
      logs,
    })
    setQueue((prev) => {
      const next = prev.slice()
      next[pos] = { ...current, row: dbRow, status: 'later' }
      return next
    })
    setPos((p) => p + 1)
    setFlipped(false)
    setSession((s) => ({ ...s, skipped: s.skipped + 1 }))
    setBusy(false)
    app.toast(`已跳过，${result.days} 天后再出现`)
  }

  // 键盘：空格翻面，1-4 评分
  useEffect(() => {
    const onKey = (event) => {
      if (showSettings || !current) return
      const target = event.target
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
      if (event.key === ' ' || event.code === 'Space') {
        event.preventDefault()
        if (!flipped) setFlipped(true)
        return
      }
      // 不看答案也能跳过：S / s
      if (event.key === 's' || event.key === 'S') {
        event.preventDefault()
        skip()
        return
      }
      if (!flipped) return
      const map = { 1: 1, 2: 2, 3: 3, 4: 4 }
      if (map[event.key]) {
        event.preventDefault()
        rate(map[event.key])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const update = (patch) => {
    const next = { ...config, ...patch }
    setConfig(next)
    saveReviewConfig(app.domainId, next)
  }

  const resetConfig = () => {
    const next = makeDefaultReviewConfig()
    setConfig(next)
    saveReviewConfig(app.domainId, next)
    app.toast('已恢复默认设置')
  }

  const nextRound = () => {
    const ahead = buildReviewPlan({ cards: model.cards, rows, logs, config, includeLater: 10 })
    if (!ahead.queue.length) {
      app.toast('没有可以提前复习的卡', 'error')
      return
    }
    setQueue(ahead.queue)
    setPos(0)
    setFlipped(false)
    setSession({ answered: 0, again: 0, skipped: 0 })
  }

  const refresh = () => {
    setRefreshKey((k) => k + 1)
    setQueue(null)
    setPos(0)
    setFlipped(false)
    app.bumpReview?.()
  }

  const loading = board.loading || reviewData.loading || queue === null
  const error = board.error || reviewData.error
  const done = queue !== null && pos >= queue.length

  if (loading && !error) {
    return (
      <div className="view">
        <Card variant="outlined">
          <Loading label="正在准备今天的卡片" />
        </Card>
      </div>
    )
  }

  if (error) {
    return (
      <div className="view">
        <Card variant="outlined">
          <h2 className="md-typescale-title-medium" style={{ marginTop: 0 }}>
            复习数据没读上来
          </h2>
          <Button variant="filled" onClick={refresh}>
            重试
          </Button>
        </Card>
      </div>
    )
  }

  return (
    <div className="view">
      <div className="review-head">
        <h2 className="md-typescale-title-large" style={{ margin: 0 }}>
          复习
        </h2>
        <div className="review-head__actions">
          <IconButton icon="refresh" label="重新读取" onClick={refresh} />
          <IconButton icon="domain" label="复习设置" onClick={() => setShowSettings(true)} />
        </div>
      </div>

      <div className="review-stats">
        <Stat value={plan.counts.due + plan.counts.updated} label="到期" tone="due" />
        <Stat value={plan.counts.newLeft} label="新卡额度" tone="new" />
        <Stat value={plan.counts.reviewedToday} label="已复习" />
        <Stat value={plan.counts.later} label="未到期" />
      </div>

      {model.cards.length === 0 && (
        <Empty title="还没有可复习的卡片">
          <p>先去对决里打出冠军，或调低「记忆卡」的门槛。</p>
          <Button variant="filled" onClick={() => navigate('anki')}>
            看得出卡规则
          </Button>
        </Empty>
      )}

      {current && (
        <Card variant="elevated" className="review-card" ref={cardRef}>
          {artwork?.img && (
            <div
              className={classNames(
                'review-card__banner',
                artwork.wide && 'review-card__banner--wide',
              )}
            >
              <img src={artwork.img} alt="" />
            </div>
          )}

          <div className="review-card__meta">
            <span className={`review-chip review-chip--${current.card.kind}`}>
              {KIND_LABELS[current.card.kind] || '卡片'}
            </span>
            {current.status === 'new' && <span className="review-chip review-chip--new">新卡</span>}
            {current.status === 'updated' && (
              <span className="review-chip review-chip--changed">内容已更新</span>
            )}
            {current.status === 'learning' && (
              <span className="review-chip review-chip--learning">再记一次</span>
            )}
            {/* 正面已经写了「场景：X」的卡，这里不再重复场景名 */}
            {!current.card.front.includes('场景：') && (
              <span className="review-card__scene">{current.card.sceneLabel}</span>
            )}
            <span className="review-card__count">
              {pos + 1} / {queue.length}
            </span>
          </div>

          <div
            className="anki-card__body review-card__front"
            dangerouslySetInnerHTML={{ __html: current.card.front }}
          />

          {!flipped ? (
            <div className="review-card__reveal">
              <Button variant="filled" icon="expand_more" onClick={() => setFlipped(true)}>
                显示答案
              </Button>
              {/* 不想看这张也不该被卡住：跳过不需要先翻面 */}
              <Button variant="text" disabled={busy} onClick={skip}>
                跳过 · {config.skipDays} 天后再出现
              </Button>
            </div>
          ) : (
            <>
              <div className="review-card__divider" />
              <div
                className="anki-card__body review-card__back"
                dangerouslySetInnerHTML={{ __html: current.card.back }}
              />

              <div className="review-ratings">
                {previews.map((btn, index) => (
                  <button
                    key={btn.key}
                    type="button"
                    className={`review-rating review-rating--${btn.key}`}
                    disabled={busy}
                    onClick={() => rate(btn.value)}
                  >
                    <span className="review-rating__label">{btn.label}</span>
                    <span className="review-rating__interval">{btn.interval}</span>
                    <span className="review-rating__key">{index + 1}</span>
                  </button>
                ))}
              </div>

              <div className="review-skip">
                <Button variant="text" icon="skip_next" disabled={busy} onClick={skip}>
                  跳过 · {config.skipDays} 天后再出现
                </Button>
                <span className="review-skip__hint">跳过不计评分，按 S 也可以</span>
              </div>
            </>
          )}
        </Card>
      )}

      {done && model.cards.length > 0 && (
        <Card variant="outlined" className="review-done">
          <div className="review-done__icon" aria-hidden="true">
            ✓
          </div>
          <h3 className="md-typescale-title-medium" style={{ margin: '4px 0' }}>
            {session.answered > 0 ? `这一轮复习了 ${session.answered} 张` : '今天没有到期卡'}
          </h3>
          {(session.again > 0 || session.skipped > 0 || plan.counts.orphan > 0) && (
            <p className="hint" style={{ margin: 0 }}>
              {session.again > 0 ? `其中 ${session.again} 张按了「重来」。` : ''}
              {session.skipped > 0 ? `跳过 ${session.skipped} 张，${config.skipDays} 天内不再出现。` : ''}
              {plan.counts.orphan > 0
                ? `${plan.counts.orphan} 张卡已不在当前出卡范围，进度保留着。`
                : ''}
            </p>
          )}
          <div className="review-done__actions">
            {plan.counts.later > 0 && (
              <Button variant="filled" icon="refresh" onClick={nextRound}>
                提前复习 10 张
              </Button>
            )}
            <Button variant="outlined" onClick={() => navigate('anki')}>
              记忆卡设置
            </Button>
          </div>
        </Card>
      )}

      <Dialog
        open={showSettings}
        onClose={() => setShowSettings(false)}
        headline="复习设置"
        actions={
          <>
            <Button variant="text" onClick={resetConfig}>
              恢复默认
            </Button>
            <Button variant="text" onClick={() => setShowSettings(false)}>
              完成
            </Button>
          </>
        }
      >
        <div className="stack">
          <Select
            label="每天最多学几张新卡"
            value={String(config.newPerDay)}
            options={NEW_PER_DAY}
            onValueChange={(v) => update({ newPerDay: Number(v) })}
          />
          <Select
            label="每天最多复习几张"
            value={String(config.reviewPerDay)}
            options={REVIEW_PER_DAY}
            onValueChange={(v) => update({ reviewPerDay: Number(v) })}
          />
          <Select
            label="记忆强度（要求记住多少才放长间隔）"
            value={String(config.requestRetention)}
            options={RETENTION_CHOICES}
            onValueChange={(v) => update({ requestRetention: Number(v) })}
          />
          <Select
            label="学习步（当天要多过几遍）"
            value={config.learningSteps}
            options={LEARNING_STEP_CHOICES}
            onValueChange={(v) => update({ learningSteps: v })}
          />
          <Select
            label="顺序"
            value={config.order}
            options={REVIEW_ORDER_OPTIONS}
            onValueChange={(v) => update({ order: v })}
          />
          <Select
            label="卡内容变了（换王）时"
            value={config.onContentChange}
            options={CONTENT_CHANGE_OPTIONS}
            onValueChange={(v) => update({ onContentChange: v })}
          />
          <Select
            label="点「跳过」后，多少天内不再出现"
            value={String(config.skipDays)}
            options={SKIP_DAY_CHOICES}
            onValueChange={(v) => update({ skipDays: Number(v) })}
          />
        </div>
      </Dialog>
    </div>
  )
}
