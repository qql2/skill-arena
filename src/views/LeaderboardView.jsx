/**
 * 排行榜（Elo 积分榜）
 * ---------------------------------------------------------------------------
 * 每个场景一张榜：积分高 → 低。积分由每次对战按 Elo 公式增减，
 * K 因子随场次衰减（<10 场 48、<30 场 32、≥30 场 20），新技巧几场就能到位。
 */

import { useEffect, useMemo, useState } from 'react'
import { useApp, useAsync } from '../lib/store.jsx'
import { SORT_MODES, START_RATING, sortLeaderboard } from '../db/normalize.js'
import { Button, Card, Empty, FilterChip, Loading, SegmentedButton } from '../ui/index.jsx'
import { RateBar } from '../ui/business.jsx'
import { techniqueBelongsToScenario } from '../lib/tech-domain.js'
import { classNames, friendlyDate } from '../lib/format.js'
import { UI_EXAMPLES } from '../lib/presets.js'


export default function LeaderboardView({ tagIds, route, navigate, replaceParams }) {
  const app = useApp()

  const [includeSub, setIncludeSub] = useState(false)
  const [sortBy, setSortBy] = useState('rating')
  // 归档技巧只作历史：默认不进榜，勾上后置底、灰显、不占名次
  const [includeArchived, setIncludeArchived] = useState(false)

  // 双败排除：该场景被标「都不适用」的技巧。纯显示层——置灰+徽标，积分数字原样。
  // 排除按精确场景键（scenarioKey）匹配，含更细场景合并的行（scenarioKey=null）不标。
  const scenarioKey = tagIds.length ? app.db.scenarioKeyOf(tagIds) : ''
  const excludedNow = useMemo(
    () =>
      new Set(
        (app.excludedCombos || []).filter((r) => r.scenarioKey === scenarioKey).map((r) => r.techniqueId),
      ),
    [app.excludedCombos, scenarioKey],
  )
  const isExcludedRow = (r) => scenarioKey && r.scenarioKey === scenarioKey && excludedNow.has(r.techniqueId)
  // 地址栏 → 界面：场景由 DuelView 统一管，这里只同步本视图自己的排序与合并开关
  useEffect(() => {
    setIncludeSub(route.params.get('sub') === '1')
    setSortBy(route.params.get('sort') || 'rating')
    setIncludeArchived(route.params.get('archived') === '1')
  }, [route])

  // 界面 → 地址栏（换场景后地址可收藏、可分享）
  useEffect(() => {
    const params = {}
    if (tagIds.length) params.tags = tagIds.join(',')
    if (includeSub) params.sub = '1'
    if (includeArchived) params.archived = '1'
    if (sortBy !== 'rating') params.sort = sortBy
    replaceParams('leaderboard', params)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tagIds, includeSub, sortBy, includeArchived])

  /** 依赖数组只接受简单表达式，join 结果单独存一份 */
  const tagKey = tagIds.join(',')

  const board = useAsync(
    () =>
      tagIds.length
        ? app.db.leaderboard({ tagIds, includeSubScenarios: includeSub, sortBy })
        : Promise.resolve([]),
    [app.version, tagIds.join(','), includeSub, sortBy],
  )

  /**
   * 榜单 = 有战绩的技巧（数据行）∪ 属于该场景但还没上过场的技巧（补录）。
   * 数据行来自 ratings：在该场景打过对就有行 —— 哪怕它现在的标签已经不匹配该场景，
   * 也照样在榜上（历史事实）；TechniquePicker 用同一并集判据列出它，两边集合一致。
   * 补录只按「属于该场景」（techniqueBelongsToScenario）补 0 战绩技巧，以起始分入榜并
   * 标「未上场」——否则一个场景只有一条技巧时榜是空的，用户会以为技巧丢了。
   * 补录与数据行共用 techniqueId 去重集；「含更细场景」只是数据行的聚合范围，不再短路补录。
   *
   * 注意：ArenaView 右侧「· 榜」不补这些 0 战绩行 —— 那份榜是 A/B 对比结果，
   * 塞未上场行会把「比过什么」和「能比什么」混在一起。
   */
  const rows = useMemo(() => {
    const list = (board.data || []).filter(
      (r) => includeArchived || r.techniqueIsActive !== false,
    )
    if (tagIds.length && app.techniques?.length) {
      const seen = new Set(list.map((r) => r.techniqueId))
      for (const t of app.techniques) {
        if (t.is_active === false || seen.has(t.id)) continue
        if (!techniqueBelongsToScenario(t, tagIds, app.parts, app.techniquesById)) continue
        seen.add(t.id)
        list.push({
          scenarioKey,
          techniqueId: t.id,
          techniqueName: t.name,
          techniqueIsActive: true,
          rating: START_RATING,
          battles: 0,
          wins: 0,
          losses: 0,
          winRate: 0,
          bestRating: START_RATING,
          lastBattleAt: null,
          unplayed: true,
        })
      }
      // 未上场行只占位、不参与排名竞争：按起始分排完后再统一压到最后。
      // 归档行（仅勾选后可见）再往后一层：它是历史，不该占名次。
      const sorted = sortLeaderboard(list, sortBy)
      const live = sorted.filter((r) => r.techniqueIsActive !== false)
      const archived = sorted.filter((r) => r.techniqueIsActive === false)
      const played = live.filter((r) => !r.unplayed)
      const unplayed = live.filter((r) => r.unplayed)
      let no = 0
      return [...played, ...unplayed, ...archived].map((r) => {
        if (r.techniqueIsActive === false) return { ...r, rank: null }
        no += 1
        return { ...r, rank: no }
      })
    }
    let no = 0
    return list.map((r) => {
      if (r.techniqueIsActive === false) return { ...r, rank: null }
      no += 1
      return { ...r, rank: no }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [board.data, includeSub, tagKey, sortBy, includeArchived, app.techniques, app.parts, app.techniquesById, scenarioKey])

  // 榜被「隐藏归档」清空时要说清不是我搜不到，否则看着像数据丢了
  const hiddenArchived = useMemo(
    () =>
      includeArchived
        ? 0
        : (board.data || []).filter((r) => r.techniqueIsActive === false).length,
    [board.data, includeArchived],
  )

  // 当前场景的两个量：技巧数（含还没上场的）和对战数（含历史数据行）。
  // 归档只剩历史、不计入；按钮分流只认这两个量，三态互斥，避免同时冒出两个入口。
  const liveRows = rows.filter((r) => r.techniqueIsActive !== false)
  const sceneTechniqueCount = liveRows.length
  const sceneBattleCount = liveRows.reduce((sum, r) => sum + (r.battles || 0), 0)
  const sceneState =
    sceneTechniqueCount === 0 ? 'no-techniques' : sceneBattleCount === 0 ? 'no-battles' : 'has-battles'
  const sceneReady = tagIds.length > 0 && !app.loading && !board.loading && !app.error

  const goCreateTechnique = () =>
    navigate('techniques', { create: '1', tags: tagIds.join(',') })

  return (
    <div className="stack">
      <Card variant="outlined">
        {/* 场景名已在同屏 banner 作大标题，这里只留视图名，避免一屏两个标题 */}
        <div className="stack-tight" style={{ marginBottom: 8 }}>
          <div className="row-wrap">
            <h2 className="md-typescale-title-small" style={{ margin: 0 }}>
              {tagIds.length ? '积分榜' : '技巧积分榜'}
            </h2>
            <div className="spacer" />
            <SegmentedButton
              value={sortBy}
              options={SORT_MODES.map((m) => ({ id: m.id, label: m.label, hint: m.hint }))}
              onChange={setSortBy}
              showCheck={false}
            />
          </div>

          {tagIds.length > 0 && (
            <div className="row-wrap" style={{ gap: 8 }}>
              <FilterChip
                label="含更细场景"
                selected={includeSub}
                onClick={() => setIncludeSub((v) => !v)}
                title={UI_EXAMPLES.mergeHint}
              />
              <FilterChip
                label="含已归档"
                selected={includeArchived}
                onClick={() => setIncludeArchived((v) => !v)}
                title="归档 = 不再上场、不再被推荐。选中后它的历史战绩也会列出来，但排到最后、灰显、不占名次。"
              />
            </div>
          )}
        </div>

        {/* 有技巧、还没打过：提示条在榜上方，按钮跟着提示走。
            旧版把按钮单独推到卡片右边缘，和说明文字离了半个屏幕。 */}
        {sceneReady && sceneState === 'no-battles' && (
          <div className="leaderboard-hint">
            <span className="md-typescale-body-medium text-faint">
              这个场景已经有技巧，但还没有对战记录，打一场就能排出积分。
            </span>
            <Button
              variant="filled"
              icon="arena"
              onClick={() => navigate('arena', { tags: tagIds.join(',') })}
            >
              去对战
            </Button>
          </div>
        )}

        {!tagIds.length && (
          <Empty title="还没有选场景">
            点上面的标签组合出一个场景，就能看到这个场景下哪条技巧积分最高。
          </Empty>
        )}

        {tagIds.length > 0 && board.loading && !rows.length && <Loading label="统计中" />}

        {tagIds.length > 0 && !board.loading && !rows.length && (
          <Empty
            title={
              hiddenArchived ? '这个场景只有已归档的技巧' : '这个场景还没有技巧'
            }
          >
            <p style={{ margin: 0 }}>
              {hiddenArchived
                ? `${hiddenArchived} 条已归档技巧在这里留下过战绩，它们不再上场。`
                : '覆盖这些标签的技巧还没建过；建一条，就能开始积累积分。'}
            </p>
            <div className="empty-action">
              {hiddenArchived > 0 ? (
                <Button variant="outlined" onClick={() => setIncludeArchived(true)}>
                  显示已归档
                </Button>
              ) : (
                <Button variant="filled" icon="add" onClick={goCreateTechnique}>
                  新建技巧
                </Button>
              )}
            </div>
          </Empty>
        )}

        {rows.length > 0 && (
          <div className="m3-board">
            {rows.map((r) => (
              <div
                key={r.techniqueId}
                className={classNames(
                  'm3-board__row',
                  r.rank !== null && r.rank <= 3 && 'is-top',
                  r.techniqueIsActive === false && 'is-archived',
                )}
              >
                <span className="m3-board__no tabular">{r.rank ?? '—'}</span>

                <div className="m3-board__main">
                  <div className="row-wrap" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="m3-link"
                      style={{ fontWeight: 600 }}
                      title="查看技巧详情"
                      onClick={() => app.openTechnique(r.techniqueId)}
                    >
                      {r.techniqueName}
                    </button>
                    {!r.techniqueIsActive && (
                      <span className="m3-badge m3-badge--neutral">已归档</span>
                    )}
                    {r.unplayed && (
                      <span
                        className="m3-badge m3-badge--ghost"
                        title="这个场景匹配它，但还没上过场；起始积分不参与排名竞争"
                      >
                        未上场
                      </span>
                    )}
                    {isExcludedRow(r) && (
                      <span
                        className="m3-badge m3-badge--bad"
                        title="双败标记：该技巧在此场景被标「都不适用」，竞技场抽取已跳过；积分不受影响"
                      >
                        已排除
                      </span>
                    )}
                  </div>

                  {r.unplayed ? (
                    <div className="row-wrap md-typescale-body-small text-faint tabular" style={{ gap: 8 }}>
                      <span>还没打过</span>
                      <span>起始 {START_RATING} 分</span>
                    </div>
                  ) : (
                    <>
                      <div className="row-wrap md-typescale-body-small text-faint tabular" style={{ gap: 8 }}>
                        <span>{r.battles} 场</span>
                        <span>胜 {r.wins}</span>
                        <span>负 {r.losses}</span>
                        <span>最高 {r.bestRating}</span>
                        <span>{friendlyDate(r.lastBattleAt)}</span>
                      </div>

                      <RateBar successes={r.wins} attempts={r.battles} showText={false} />
                    </>
                  )}
                </div>

                <div className="m3-board__score">
                  <span className="md-typescale-title-large tabular">{r.rating}</span>
                  <span className="md-typescale-label-small text-faint">积分</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}
