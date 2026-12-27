/**
 * 对决页：把「排行榜」和「对战」合成一个一级页面。
 * ---------------------------------------------------------------------------
 * 两者本来就是同一个上下文的两面 —— 同一组标签场景，一边看谁强、一边裁决谁强。
 * 之前是两个一级页面，各自维护一份场景选择，切页还要重新选。
 *
 * 结构按 MD3：
 *   一级导航（对决）→ primary tabs（排行榜 / 对战）→ 共享的场景筛选 → 视图内容
 * 场景状态只存一份，写在地址栏里，两个 tab 都从它读。
 */

import { useEffect, useMemo, useState } from 'react'
import { useApp } from '../lib/store.jsx'
import { ScenarioFilter } from '../components/ScenarioFilter.jsx'
import { ScenarioBanner } from '../components/ScenarioBanner.jsx'
import { SegmentedButton } from '../ui/index.jsx'
import ArenaView from './ArenaView.jsx'
import LeaderboardView from './LeaderboardView.jsx'

const DUEL_TABS = [
  { id: 'leaderboard', label: '排行榜', short: '排行', icon: 'leaderboard' },
  { id: 'arena', label: '对战', short: '对战', icon: 'arena' },
]

/** 稳定引用，避免每次渲染新建 Set 触发 ScenarioFilter 重算 */
const NO_TAGS = new Set()
const noop = () => {}

/** 地址栏 tags 参数 → 场景标签数组 */
const parseTags = (route) =>
  (route.params.get('tags') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

export default function DuelView({ route, navigate, replaceParams }) {
  const app = useApp()
  const tab = route.path === 'leaderboard' ? 'leaderboard' : 'arena'
  // 初值直接读地址栏：带着场景进页面时筛选器初始收起，不闪一下展开态
  const [tagIds, setTagIds] = useState(() => parseTags(route))

  // 地址栏 → 场景。切 tab 时父级会把 tags 带过去，场景因此得以保持
  useEffect(() => {
    setTagIds(parseTags(route))
  }, [route])

  /** 当前场景的统计（对战数/技巧数），用于 banner 副标题 */
  const scenarioStat = useMemo(() => {
    if (!tagIds.length) return null
    // 后端 scenario_key 已排序去重；用同一归一化，标签点选顺序不同也查得到
    const key = app.db.scenarioKeyOf(tagIds)
    return (app.scenarioStats || []).find((s) => s.scenario_key === key) || null
  }, [app.scenarioStats, app.db, tagIds])

  const updateTags = (next) => {
    setTagIds(next)
    replaceParams(tab, next.length ? { tags: next.join(',') } : undefined)
  }

  return (
    <div className="stack">
      {/* 用 segmented button 而不是再叠一组 tabs：顶部一级导航已经是 tabs，
          同款下划线样式会让人分不清层级。
          icon 用 DUEL_TABS 里已定义的语义图标（记分板/柱状图）：两者是并列视图，
          不是勾选项，且图标位常驻让切换时控件宽度不跳。 */}
      <div className="duel-switch">
        <SegmentedButton
          value={tab}
          variant="filled"
          options={DUEL_TABS.map((t) => ({ id: t.id, label: t.label, icon: t.icon }))}
          onChange={(id) => navigate(id, tagIds.length ? { tags: tagIds.join(',') } : undefined)}
        />
      </div>

      <ScenarioFilter
        tags={app.tags}
        tagsById={app.tagsById}
        selected={tagIds}
        techFilterTags={NO_TAGS}
        onTagToggle={(id) =>
          updateTags(tagIds.includes(id) ? tagIds.filter((x) => x !== id) : [...tagIds, id])
        }
        onTechFilterTagToggle={noop}
        onPick={updateTags}
        onCleared={(count) => app.toast(`已清除 ${count} 个筛选`)}
        scenarioStats={app.scenarioStats}
        loading={app.loading}
      />

      {tagIds.length > 0 && (
        <ScenarioBanner
          tagIds={tagIds}
          tagsById={app.tagsById}
          domainId={app.domainId}
          battles={scenarioStat?.battles || 0}
          techniqueCount={scenarioStat?.technique_count || 0}
        />
      )}

      {tab === 'leaderboard' ? (
        <LeaderboardView
          tagIds={tagIds}
          route={route}
          navigate={navigate}
          replaceParams={replaceParams}
        />
      ) : (
        <ArenaView
          tagIds={tagIds}
          goLeaderboard={(ids) => navigate('leaderboard', { tags: (ids || []).join(',') })}
        />
      )}
    </div>
  )
}
