/**
 * 竞技场（核心页）
 * ---------------------------------------------------------------------------
 * 流程：选场景 → 抽两个技巧（或手动指定任选两个）→ 你当裁判点 A 胜 / B 胜
 *       → 数据库记一场对战 → 触发器按 Elo 重算该场景积分 → 旁边榜单即时变化。
 *
 * 抽签规则（本地随机，不落库；排序/轮转/避让的实现见 db/normalize.js 的 pickTwo，CLI 共用同一份）：
 *   1. 先在「属于该场景」的活跃技巧里抽（场景标签全部命中技巧适用标签，与排行榜同一判据）；
 *   2. 不足 2 条再从该场景已经打过对的技巧里补；
 *   3. 再不够就放宽到全部活跃技巧 —— 技巧不与场景强绑定，任何技巧都能在任何场景参战；
 *   4. 尽量避开刚打过的上一组（免得连刷同一场）。
 *
 * 积分：参战者在该场景没有积分时，自动以 1500 起步（数据库 ratings 行按需建立）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useApp, useAsync } from '../lib/store.jsx'
import { BATTLE_RESULT, eloDelta, START_RATING, pairKeyOf, pickTwo } from '../db/index.js'
import {
  Button,
  Card,
  Empty,
  Icon,
  Loading,
  SegmentedButton,
  TextField,
} from '../ui/index.jsx'
import { InfoHint, PartsChips, RecoveryPanel } from '../ui/business.jsx'
import { dimExpectedOf, battleScenariosOf, techniqueBelongsToScenario } from '../lib/tech-domain.js'
import { useTechniqueImages, resolveTechniqueImage } from '../lib/technique-images.js'
import { TechniquePicker } from '../components/TechniquePicker.jsx'
import { ComposeModal } from '../components/ComposeModal.jsx'
import { classNames, scenarioLabel, todayIso } from '../lib/format.js'

/**
 * 抽卡档位（2026-11-26 精简为两档，用户裁定）。
 *
 * 「匹配」不再是可选档：匹配度是**隐式前置**，任何档位都先按匹配度排，
 * 匹配度相同才比次键 —— 因为「越匹配越该先上」是默认预期，不该让用户选。
 *   high   高分：次键 = 该场景积分（高 → 低）
 *   recent 最近：次键 = 创建时间（新 → 旧；不看修改时间）
 */
const DRAW_MODES = [
  { id: 'high', label: '高分优先', hint: '按本场景积分从高到低排，优先抽强强对话' },
  { id: 'recent', label: '最新优先', hint: '按录入时间从新到旧排，优先验证刚记下的技巧' },
]

/**
 * 抽卡池放宽时的说明。
 * 常规态（预计适用场景）不显示任何池文案：那是默认行为，讲出来只是噪音；
 * 只有真的放宽了才解释一句，否则用户会以为「榜上有的技巧抽不出来」是 bug。
 */
const POOL_FALLBACK_NOTE = {
  该场景打过对: '预计适用的不足 2 条，已放宽到本场景打过对的',
  全部活跃技巧: '可比的技巧不足 2 条，已放宽到全部活跃技巧',
}

/** 旧档位名 → 新档位：老用户 localStorage 里可能还存着 rating / smart 之类 */
const LEGACY_DRAW_MODE = { rating: 'high', smart: 'high', rated: 'high', expected: 'high', weak: 'high', random: 'high' }

function loadDrawMode() {
  try {
    const raw = localStorage.getItem('arena.drawMode')
    const v = LEGACY_DRAW_MODE[raw] || raw
    return DRAW_MODES.some((m) => m.id === v) ? v : 'high'
  } catch {
    return 'high'
  }
}

export default function ArenaView({ tagIds, goLeaderboard }) {
  const app = useApp()
  const { tags, tagsById, techniques, excludedCombos, pairFlags } = app
  // 技巧配图（云端优先，本机兜底）：有图时在技巧名左侧贴 40×40 小图，不做大图（A/B 对比优先）
  const techniqueImages = useTechniqueImages()
  const lastPairRef = useRef(null)
  // 确定性抽卡的轮转指针：换一组/投票后 +1 换下一对；切场景/切档位归零（回到榜首对）
  const drawOffsetRef = useRef(0)

  // ------------------------------------------------------------ 场景选择
  // 由 DuelView 持有并写地址栏，这里只读 —— 排行榜 tab 用的是同一份场景
  const selectedTags = tagIds

  // ------------------------------------------------ 判定状态（先声明，抽签 effect 里要重置它们）
  const [pair, setPair] = useState(null)
  const [poolSource, setPoolSource] = useState('')
  const [voteState, setVoteState] = useState({ result: null, saving: false, deltas: null })
  const [noteText, setNoteText] = useState('')
  const [drawMode, setDrawMode] = useState(loadDrawMode)
  const changeDrawMode = useCallback((m) => {
    setDrawMode(m)
    drawOffsetRef.current = 0 // 切档位回到榜首对
    try {
      localStorage.setItem('arena.drawMode', m)
    } catch {
      /* 隐私模式等存储不可用时静默降级为会话内记忆 */
    }
  }, [])

  // ------------------------------------------------------------ 当前场景榜单（含更细场景合并，样本少也有参考）
  // 这份榜只放「打过对」的积分行，不补 0 战绩的未上场技巧：
  // 它是对战页的 A/B 对比结果，混入未上场行会让「谁比过谁」失去参照。
  // （完整榜 LeaderboardView 才补未上场行，两处口径故意不同。）
  const board = useAsync(
    () =>
      selectedTags.length
        ? app.db.leaderboard({ tagIds: selectedTags, includeSubScenarios: true })
        : Promise.resolve([]),
    [app.version, selectedTags.join(',')],
  )
  const ratedIds = useMemo(() => new Set((board.data || []).map((r) => r.techniqueId)), [board.data])
  const ratingMap = useMemo(
    () => new Map((board.data || []).map((r) => [r.techniqueId, r.rating ?? 0])),
    [board.data],
  )
  const activePool = useMemo(() => techniques.filter((t) => t.is_active !== false), [techniques])

  // 双败排除：当前场景（scenario_key 精确匹配）被判「都不适用」的技巧集合。
  // 场景级判断，不全局封杀——别的场景照常抽；高分/生疏/最近档也不受影响（见 drawPair）。
  const currentScenarioKey = selectedTags.length ? app.db.scenarioKeyOf(selectedTags) : ''
  const excludedIds = useMemo(
    () =>
      new Set(
        (excludedCombos || []).filter((r) => r.scenarioKey === currentScenarioKey).map((r) => r.techniqueId),
      ),
    [excludedCombos, currentScenarioKey],
  )
  /** 恢复入口数据：本场景已排除的技巧（带名字，场景选择器展开时可见可撤） */
  const excludedRows = useMemo(
    () =>
      (excludedCombos || [])
        .filter((r) => r.scenarioKey === currentScenarioKey)
        .map((r) => ({ id: r.techniqueId, name: app.techniquesById.get(r.techniqueId)?.name || '（已删技巧）' })),
    [excludedCombos, currentScenarioKey, app.techniquesById],
  )

  // 组合避让：本场景下「这一对技巧」被判「比不出 / 都不行」的累计次数（场景级隔离，换场景不连坐）
  const avoidMap = useMemo(() => {
    const map = new Map()
    for (const f of pairFlags || []) {
      if (f.scenarioKey !== currentScenarioKey) continue
      if (!(f.skipCount > 0)) continue
      map.set(pairKeyOf(f.aId, f.bId), f.skipCount)
    }
    return map
  }, [pairFlags, currentScenarioKey])
  const avoidCount = useCallback((aId, bId) => avoidMap.get(pairKeyOf(aId, bId)) ?? 0, [avoidMap])

  /** 恢复区：本场景已避让的组合（带名字和次数），点 × 撤销 */
  const pairRows = useMemo(() => {
    const rows = []
    for (const f of pairFlags || []) {
      if (f.scenarioKey !== currentScenarioKey) continue
      if (!(f.skipCount > 0)) continue
      const a = app.techniquesById.get(f.aId)?.name
      const b = app.techniquesById.get(f.bId)?.name
      if (!a || !b) continue
      rows.push({ ...f, text: `${a} × ${b}` })
    }
    return rows.sort((x, y) => y.skipCount - x.skipCount)
  }, [pairFlags, currentScenarioKey, app.techniquesById])

  /** 撤销某一对的避让计数 */
  const restorePair = async (row) => {
    try {
      await app.db.pairFlags.remove(row.aId, row.bId, currentScenarioKey)
      app.toast('已撤销避让：这一对恢复等概率抽取', 'success')
      app.bump()
      app.reload()
    } catch (err) {
      app.reportError(err, { action: 'removePairFlag' })
    }
  }

  /** 误标后悔药：从本场景排除名单移除单条，恢复抽取 */
  const restoreExcluded = async (techniqueId) => {
    try {
      await app.db.excludedCombos.remove(techniqueId, currentScenarioKey)
      app.toast('已恢复：该技巧重新参与本场景抽取', 'success')
      app.bump()
      app.reload()
    } catch (err) {
      app.reportError(err, { action: 'removeExcludedCombo' })
    }
  }

  // ------------------------------------------------------------ 抽签（三级回退）
  const drawPair = useCallback((opts = {}) => {
    if (!selectedTags.length) return
    const skipIds = opts.skipIds ?? excludedIds
    // 归属判据与排行榜/选择器统一：场景标签全部命中技巧适用标签
    // （多挂场景外维度的技巧也入池，否则它永远 0 战绩、榜上补录永远停在「未上场」）
    const coversAll = (t) => techniqueBelongsToScenario(t, selectedTags, app.parts, app.techniquesById)
    // 历史排除名单（双败期数据）始终生效，但保底：滤完剩 <2 条就不启用（宁可抽到，不能抽空）
    let baseActive = activePool
    if (skipIds.size) {
      const filtered = activePool.filter((t) => !skipIds.has(t.id))
      if (filtered.length >= 2) baseActive = filtered
    }
    const preferred = baseActive.filter(coversAll)
    const rated = baseActive.filter((t) => ratedIds.has(t.id))
    let source = '预计适用场景'
    let pool = preferred
    // 高分档 = 场景积分直排：打过对的技巧（board 口径，含画像悬空的实战验证条）必须全量入池，
    // 否则排行榜高分条会被悬空规则漏抽（例：蓄力极限压后在「正手·身体发力感」榜第二却抽不出）。
    if (drawMode === 'high') {
      pool = [...new Map([...preferred, ...rated].map((t) => [t.id, t])).values()]
    }
    if (pool.length < 2) {
      pool = [...new Map([...preferred, ...rated].map((t) => [t.id, t])).values()]
      source = '该场景打过对'
    }
    if (pool.length < 2) {
      pool = baseActive
      source = '全部活跃技巧'
    }
    const next = pickTwo(pool, {
      mode: drawMode,
      selectedTags,
      ratingMap,
      offset: drawOffsetRef.current,
      tagsById,
      avoidCount,
      skipPair: opts.skipPair,
      lastPair: lastPairRef.current,
    })
    if (next) {
      lastPairRef.current = { a: next[0].id, b: next[1].id }
      setPair(next)
      setPoolSource(source)
      setVoteState({ result: null, saving: false, deltas: null })
    }
  }, [activePool, ratedIds, ratingMap, selectedTags, drawMode, excludedIds, tagsById, avoidCount, app.parts, app.techniquesById])

  // 场景变化自动重抽：首次挂载 / 切场景都换一对——否则卡上挂着上个场景的旧对，
  // 用户以为「抽签又出这两条」，其实是没重抽。
  // 依赖 techniques.length：直链进入（#/arena?tags=…）时 URL 先解析出场景、技巧数据后到，
  // 只盯 selectedTags 会让首次抽签撞上空池 → 页面永远停在「还开不了赛」。
  const lastScenarioRef = useRef(null)
  useEffect(() => {
    if (!selectedTags.length) {
      lastScenarioRef.current = ''
      setPair(null)
      setPoolSource('')
      setVoteState({ result: null, saving: false, deltas: null })
      return
    }
    const key = app.db.scenarioKeyOf(selectedTags)
    if (lastScenarioRef.current === key) {
      if (!pair) drawPair() // 同场景、数据刚到位（首屏异步）→ 补抽一次
      return
    }
    lastScenarioRef.current = key
    drawOffsetRef.current = 0 // 新场景从榜首对开始
    drawPair()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTags, techniques.length])
  // 切抽卡优先级：立即按新档位重抽当前对（顺序对两张卡都生效）
  useEffect(() => {
    if (pair) drawPair()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawMode])

  // ------------------------------------------------------------ 判定
  const vote = async (result) => {
    if (!pair || voteState.saving) return
    const entryA = (board.data || []).find((r) => r.techniqueId === pair[0].id)
    const entryB = (board.data || []).find((r) => r.techniqueId === pair[1].id)
    const deltas = eloDelta({
      ratingA: entryA?.rating ?? START_RATING,
      battlesA: entryA?.battles ?? 0,
      ratingB: entryB?.rating ?? START_RATING,
      battlesB: entryB?.battles ?? 0,
      result,
    })
    setVoteState({ result, saving: true, deltas })
    try {
      await app.db.battles.create({
        techniqueAId: pair[0].id,
        techniqueBId: pair[1].id,
        result,
        tagIds: selectedTags,
        occurredOn: todayIso(),
        note: noteText.trim() || null,
      })
      const winner = result === BATTLE_RESULT.a ? pair[0] : pair[1]
      const dA = deltas.deltaA
      const dB = deltas.deltaB
      app.toast(`已记录：${winner.name} 胜（A ${dA >= 0 ? '+' : ''}${dA} / B ${dB >= 0 ? '+' : ''}${dB}）`, 'success')
      setVoteState({ result, saving: false, deltas })
      setNoteText('')
      app.bump()
      setTimeout(() => {
        drawOffsetRef.current += 1 // 投票后轮转下一对，避免榜首对无限重赛
        drawPair()
      }, 900)
    } catch (err) {
      app.reportError(err, { action: 'createBattle' })
      setVoteState({ result: null, saving: false, deltas: null })
    }
  }

  // ------------------------------------------------- 比不出 / 都不行（组合避让）
  // 不写 battles / ratings（积分体系零接触），只给「这一对 × 本场景」的计数 +1。
  // 抽卡按 N/(N+1) 概率跳过 —— 次数越多越难抽到，但不硬封（2026-11-26 用户裁定：替换原永久排除）。
  const markUnclear = async () => {
    if (!pair || voteState.saving || !currentScenarioKey) return
    setVoteState({ result: null, saving: true, deltas: null })
    const [a, b] = pair
    try {
      const next = await app.db.pairFlags.bump(a.id, b.id, currentScenarioKey)
      const pct = Math.round((next / (next + 1)) * 100)
      app.toast(`已记一次：这对在该场景跳过概率 ${pct}% · 未记对战、积分不变`, 'success')
      setVoteState({ result: null, saving: false, deltas: null })
      app.bump()
      app.reload() // 后台刷新计数；本地先跳过这一对立即重抽，不等网络
      drawPair({ skipPair: [a.id, b.id] })
    } catch (err) {
      app.reportError(err, { action: 'bumpPairFlag' })
      setVoteState({ result: null, saving: false, deltas: null })
    }
  }

  // ------------------------------------------------------------ 手动换人（卡片上的「切换」）
  // pickerSide: null = 关闭；0/1 = 正在给 A/B 方挑技巧
  const [pickerSide, setPickerSide] = useState(null)
  // composeBase: 正在为哪张卡快速组合（蛇形原行）
  const [composeBase, setComposeBase] = useState(null)

  const swapTechnique = (t) => {
    if (!pair) return
    const next = pickerSide === 0 ? [t, pair[1]] : [pair[0], t]
    lastPairRef.current = { a: next[0].id, b: next[1].id }
    setPair(next)
    setPoolSource('手动指定')
    setVoteState({ result: null, saving: false, deltas: null })
    setPickerSide(null)
  }

  // ------------------------------------------------------------ 渲染
  // 侧榜只回答「现在谁强过谁」：归档技巧已不上场，不列进来。
  // 要看历史战绩去排行榜勾「含已归档」（那边置底灰显）。
  const boardRows = (board.data || []).filter((r) => r.techniqueIsActive !== false)
  const archivedHidden = (board.data || []).length - boardRows.length
  const scenarioName = scenarioLabel(selectedTags, tagsById)

  return (
    <div className="arena-layout">
      <div className="stack">
        {selectedTags.length > 0 && (
          <RecoveryPanel
            excludedRows={excludedRows}
            onRemoveExcluded={restoreExcluded}
            pairRows={pairRows}
            onRemovePairFlag={restorePair}
          />
        )}

        {selectedTags.length === 0 && (
          <Card variant="filled">
            <Empty title="先选一个场景">
              场景 = 标签组合。比如勾「反手」+「拉下旋」，系统就会在这个情境下抽两个技巧，让你裁决谁更管用。
            </Empty>
          </Card>
        )}

        {selectedTags.length > 0 && pair && (
          <>
            <div className="arena-head">
              <div className="arena-head__top">
                <h2 className="md-typescale-title-large" style={{ margin: 0 }}>
                  这一对，谁更强？
                  <InfoHint label="判定规则">
                    <p>
                      <strong>更强</strong>＝记一场对战并按 Elo 结算；改判去「记录」页，积分自动重算。
                    </p>
                    <p>
                      <strong>比不出</strong>＝这一对在这个场景难分高下（或都不行）：只记一次、不记对战、积分不变。
                      次数越多越难再抽到（1 次跳过 50%，3 次 75%），可在场景筛选里撤销。
                    </p>
                  </InfoHint>
                </h2>
                <div className="spacer" />
                <Button
                  variant="text"
                  icon="refresh"
                  title="换一组：抽下一对（不影响已记的对战）"
                  onClick={() => {
                    drawOffsetRef.current += 1
                    drawPair()
                  }}
                  disabled={voteState.saving}
                >
                  换一组
                </Button>
              </div>
              <div className="arena-head__tools">
                <SegmentedButton
                  value={drawMode}
                  options={DRAW_MODES}
                  onChange={changeDrawMode}
                  showCheck={false}
                />
                {POOL_FALLBACK_NOTE[poolSource] && (
                  <span className="md-typescale-body-small text-faint">
                    {POOL_FALLBACK_NOTE[poolSource]}
                  </span>
                )}
              </div>
            </div>

            <div className="arena-duel">
              {pair.map((t, idx) => {
                const entry = (board.data || []).find((r) => r.techniqueId === t.id)
                const rating = entry?.rating ?? START_RATING
                const side = idx === 0 ? BATTLE_RESULT.a : BATTLE_RESULT.b
                const won = voteState.result === side
                const delta = idx === 0 ? voteState.deltas?.deltaA : voteState.deltas?.deltaB
                const usedScenarios = battleScenariosOf(t.id, app.techScenarios, tagsById)

                return (
                  <Card
                    key={t.id}
                    variant={won ? 'filled' : 'outlined'}
                    className={classNames('arena-card', won && 'is-winner')}
                  >
                    <div className="row">
                      <span className="arena-side">{idx === 0 ? 'A' : 'B'}</span>
                      <div className="spacer" />
                      <Button variant="text" title="换一条技巧参战" onClick={() => setPickerSide(idx)}>
                        切换
                      </Button>
                      <Button
                        variant="text"
                        title="与其他技巧组合成新的组合技巧"
                        onClick={() => setComposeBase(t)}
                      >
                        组合
                      </Button>
                    </div>

                    {won && (
                      <div className="winner-mark">
                        <Icon name="check_circle" size={16} />
                        本场胜
                      </div>
                    )}

                    <div className="arena-name-row">
                      {resolveTechniqueImage(t, techniqueImages) && (
                        <img
                          className="arena-thumb"
                          src={resolveTechniqueImage(t, techniqueImages)}
                          alt=""
                          loading="lazy"
                        />
                      )}
                      <button
                        type="button"
                        className="m3-link arena-name"
                        title="查看技巧详情"
                        onClick={() => app.openTechnique(t.id)}
                      >
                        {t.name}
                      </button>
                    </div>

                    {t.detail && (
                      <p className="arena-detail md-typescale-body-medium text-muted">{t.detail}</p>
                    )}

                    {t.expected_tags?.length > 0 && (
                      <p
                        className="arena-tagline md-typescale-body-small text-faint"
                        title="预计适用即完整画像：所选场景需覆盖技巧的全部约束维度"
                      >
                        预计适用：{dimExpectedOf(t, tagsById)}
                      </p>
                    )}

                    {usedScenarios.length > 0 && (
                      <p
                        className="arena-tagline md-typescale-body-small text-faint"
                        title="实战记录：该技巧在哪些场景打过（场次·战绩），按场次排序"
                      >
                        打过：
                        {usedScenarios
                          .slice(0, 3)
                          .map((s) => `${s.text} ${s.battles}战${s.wins}胜${s.losses}负`)
                          .join(' · ')}
                        {usedScenarios.length > 3 && ` 等${usedScenarios.length}个场景`}
                      </p>
                    )}

                    <PartsChips
                      compact
                      parent={t}
                      parts={app.parts}
                      techniquesById={app.techniquesById}
                      onOpen={(cid) => app.openTechnique(cid)}
                    />

                    <div className="arena-rating">
                      <span className="arena-rating__value tabular">{rating}</span>
                      <span className="arena-rating__unit md-typescale-body-small text-muted">
                        {entry
                          ? `分 · ${entry.battles} 战 ${entry.wins} 胜 ${entry.losses} 负`
                          : `首战 · ${START_RATING} 起步`}
                      </span>
                      {voteState.deltas && delta !== undefined && (
                        <span
                          className={classNames(
                            'arena-delta',
                            delta >= 0 ? 'up' : 'down',
                            'tabular',
                          )}
                        >
                          {delta >= 0 ? '+' : ''}
                          {delta}
                        </span>
                      )}
                    </div>

                    <Button
                      variant={won ? 'filled' : 'tonal'}
                      onClick={() => vote(side)}
                      loading={voteState.saving && won}
                      icon={won ? 'check' : undefined}
                    >
                      {won ? '判它更强' : '更强'}
                    </Button>
                  </Card>
                )
              })}

              {/* VS 徽章：纯装饰（A/B 角标已表达对比关系），栅格定位夹在两卡中缝 */}
              <div className="arena-vs" aria-hidden="true">
                <span className="arena-vs__label">VS</span>
              </div>
            </div>

            <div style={{ textAlign: 'center' }}>
              <Button
                variant="text"
                loading={voteState.saving && !voteState.result}
                onClick={markUnclear}
              >
                比不出 / 都不行？记一次并换一组
              </Button>
            </div>

            <TextField label="本场备注（可选）" value={noteText} onValueChange={setNoteText} />
          </>
        )}

        {selectedTags.length > 0 && !pair && !board.loading && (
          <Card variant="filled">
            <Empty title="这个场景还开不了赛">
              {activePool.length < 2
                ? '活跃技巧不足 2 条 —— 先去「技巧」页添加。'
                : '点击下方按钮开始。'}
            </Empty>
            {activePool.length >= 2 && (
              <div style={{ textAlign: 'center' }}>
                <Button variant="filled" onClick={drawPair}>
                  开始抽签
                </Button>
              </div>
            )}
          </Card>
        )}
      </div>

      <aside className="stack">
        <Card variant="outlined">
          <div className="row-wrap" style={{ marginBottom: 8 }}>
            <h2 className="md-typescale-title-small" style={{ margin: 0 }}>
              {selectedTags.length ? `${scenarioName} · 榜` : '积分榜'}
              <InfoHint label="榜单口径">
                把「包含这些标签的更细场景」一并合并，积分按场次加权平均。
              </InfoHint>
            </h2>
            <div className="spacer" />
            <Button variant="text" onClick={() => goLeaderboard(selectedTags)}>
              完整榜
            </Button>
          </div>

          {board.loading && <Loading />}

          {!board.loading && boardRows.length === 0 && (
            <p className="md-typescale-body-medium text-faint">
              {selectedTags.length
                ? archivedHidden
                  ? `这个场景只剩已归档的 ${archivedHidden} 条技巧 —— 它们不再上场，去「完整榜」勾「含已归档」可看历史战绩。`
                  : '这个场景还没打过 —— 打第一场，榜就出现了。'
                : '先在上面选一个场景，这里会显示该场景的积分榜。'}
            </p>
          )}

          {boardRows.length > 0 && (
            <div className="m3-rank">
              {boardRows.map((row, i) => {
                const inPair =
                  pair && (row.techniqueId === pair[0].id || row.techniqueId === pair[1].id)
                return (
                  <button
                    key={row.techniqueId}
                    type="button"
                    className={classNames('m3-rank__row', inPair && 'is-active')}
                    onClick={() => app.openTechnique(row.techniqueId)}
                  >
                    <span className="m3-rank__no tabular">{i + 1}</span>
                    <span className="m3-rank__name">{row.techniqueName}</span>
                    <span className="m3-rank__rating tabular">{row.rating}</span>
                    <span className="m3-rank__meta tabular">
                      {row.battles}战 {row.wins}/{row.losses}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </Card>
      </aside>

      {pickerSide !== null && pair && (
        <TechniquePicker
          title={`${pickerSide === 0 ? 'A' : 'B'} 方换人 · ${scenarioName || '未选场景'}`}
          techniques={activePool}
          boardRows={boardRows}
          inheritTags={selectedTags}
          tags={tags}
          tagsById={tagsById}
          excludeId={pickerSide === 0 ? pair[1]?.id : pair[0]?.id}
          onPick={swapTechnique}
          onClose={() => setPickerSide(null)}
        />
      )}

      {composeBase && (
        <ComposeModal
          baseTech={composeBase}
          submitLabel="创建并挑战"
          description="创建后直接上场对决。成分相同的组合视为重复。"
          inheritTags={selectedTags}
          onClose={() => setComposeBase(null)}
          onDone={(nt) => {
            if (!pair) return
            const next = pair[0]?.id === composeBase.id ? [composeBase, nt] : [nt, composeBase]
            lastPairRef.current = { a: next[0].id, b: next[1].id }
            setPair(next)
            setPoolSource('组合挑战')
            setVoteState({ result: null, saving: false, deltas: null })
            setComposeBase(null)
            app.toast(`「${nt.name}」上场挑战！投「更强」记录这场对决`, 'success')
          }}
        />
      )}
    </div>
  )
}
