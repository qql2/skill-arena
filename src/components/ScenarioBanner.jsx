/**
 * 场景 Banner：选中场景后给一个视觉锚点。
 * ---------------------------------------------------------------------------
 * 图源回退（越靠前优先级越高）：
 *   1. 用户为该场景指定的图（localStorage，后续可入库）
 *   2. 场景图（量级大的场景直接配图，键是排序归一化后的场景键）
 *   3. Banner 宽图（由 tag_ids 推导动作位，168px 高的横槽用这一套）
 *   4. 旧方图（技巧详情页那套，保证没被覆盖到的场景图不变）
 *   5. 主题色渐变兜底 —— 通用场景下大部分组合没有图，兜底不能是空白
 *
 * 这层设计是为「通用竞技场」准备的：内置图库若配置了，只对它声明的那个域生效，
 * 其余域由使用者自己传图，没有图的场景也不会难看，绝不跨库串图。
 */

import { useState } from 'react'
import { Icon } from '../ui/index.jsx'
import { ScenarioCoverDialog } from './ScenarioCoverDialog.jsx'
import { labelsOf } from '../lib/tech-domain.js'
import {
  loadScenarioCovers,
  resolveScenarioArtwork,
} from '../lib/illustration.js'
import { scenarioKeyOf } from '../db/normalize.js'

export function ScenarioBanner({
  tagIds,
  tagsById,
  domainId,
  battles = 0,
  techniqueCount = 0,
}) {
  const [covers, setCovers] = useState(() => loadScenarioCovers())
  const [coverOpen, setCoverOpen] = useState(false)
  const name = labelsOf(tagIds, tagsById)
  // 场景键必须排序归一化：同一个组合按不同顺序点选才是同一个场景
  const key = scenarioKeyOf(tagIds)

  // 图源回退链（自定义封面 → 场景图 → 宽图 → 方图）与复习卡共用一份，见 illustration.js
  const { img, wide } = resolveScenarioArtwork(tagIds, covers, domainId)

  return (
    <div className={wide ? 'scenario-banner scenario-banner--wide' : 'scenario-banner'}>
      {img ? (
        <img
          className={wide ? 'scenario-banner__img scenario-banner__img--wide' : 'scenario-banner__img'}
          src={img}
          alt=""
        />
      ) : (
        <div className="scenario-banner__fallback" aria-hidden="true" />
      )}
      <div className="scenario-banner__scrim" aria-hidden="true" />
      <div className="scenario-banner__body">
        <div className="scenario-banner__title">{name}</div>
        <div className="scenario-banner__meta">
          {battles} 场对战 · {techniqueCount} 条技巧
        </div>
      </div>

      <button
        type="button"
        className="scenario-banner__edit"
        aria-label="更换场景封面"
        title="更换封面"
        onClick={() => setCoverOpen(true)}
      >
        <Icon name="edit" size={17} />
      </button>

      <ScenarioCoverDialog
        open={coverOpen}
        onClose={() => setCoverOpen(false)}
        scenarioKey={key}
        scenarioName={name}
        onSaved={setCovers}
      />
    </div>
  )
}
