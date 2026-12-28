/**
 * 示例技巧库（只读演示）
 * ---------------------------------------------------------------------------
 * 单一入口：`#/demo`。
 * 数据直接来自 buildStarterPayload()，只在这一页渲染：不写 localStorage、
 * 不进入用户自己的知识库；新访客默认不会落到这里，避免把示例当成自己的数据。
 */

import { useMemo } from 'react'
import { buildStarterPayload } from '../lib/starter.js'
import { Button, Card, Divider } from '../ui/index.jsx'

export default function DemoView({ navigate }) {
  const data = useMemo(() => buildStarterPayload(), [])
  const techniques = data.techniques || []
  const battles = data.battles || []

  return (
    <div className="stack">
      <Card variant="outlined" className="stack">
        <h2 className="md-typescale-title-medium" style={{ margin: 0 }}>
          这是示例技巧库
        </h2>
        <p className="md-typescale-body-medium text-faint" style={{ margin: 0 }}>
          {techniques.length} 条现成技巧、{battles.length} 场历史对决，用来看看这里长什么样。
          示例数据只在本页展示，不会写进你自己的工作区。
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button variant="filled" onClick={() => navigate('techniques')}>
            开始建自己的库
          </Button>
          <Button variant="text" onClick={() => navigate('login')}>
            注册后可多设备同步
          </Button>
        </div>
      </Card>

      <h3 className="md-typescale-title-small" style={{ margin: '8px 0 0' }}>
        技巧
      </h3>

      {techniques.map((t) => (
        <Card key={t.id} variant="outlined" className="stack">
          <div className="md-typescale-title-small">{t.name}</div>
          {t.detail && (
            <div className="md-typescale-body-small text-faint">{t.detail}</div>
          )}
          {t.problem && (
            <div className="md-typescale-body-small text-faint">解决：{t.problem}</div>
          )}
          <Divider />
          <div className="md-typescale-label-small text-faint">{t.source || '示例来源'}</div>
        </Card>
      ))}

      <p className="md-typescale-body-small text-faint" style={{ margin: '4px 0 0' }}>
        这些是通用示例，不动你的数据。想改成自己的，回工作区新建技巧就行。
      </p>
    </div>
  )
}
