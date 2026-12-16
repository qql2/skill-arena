/**
 * 首次进站引导
 * ---------------------------------------------------------------------------
 * 出现条件：`arena_ensure_default_domain()` 说 needs_onboarding（workspaces.onboarding_done_at 为空），
 * 且当前工作区只有默认知识库。点过「知道了」就永久收起（落库，换设备也不会再弹）。
 *
 * 只说「下一步做什么」：库已经建好是常识，不占一行；
 * 对决要两条技巧才开打，所以第一步就要求写两条。
 *
 * 形态选择：顶部卡片，不做全屏遮罩 ——
 *   · 遮罩会挡住「我就想先自己点一点」的人
 *   · 两步里的按钮都是真入口，用户可以不按顺序、也可以直接玩
 */

import { useApp } from '../lib/store.jsx'
import { Button, Card } from '../ui/index.jsx'

export default function WelcomeGuide({ navigate }) {
  const app = useApp()
  const guide = app.onboarding
  if (!guide?.needs) return null

  const steps = [
    {
      title: '新建两条技巧',
      body: '对决要两条才开打。各写一句就行，比如「发球盯对方手腕」。',
      action: { label: '去新建', onClick: () => navigate('techniques') },
    },
    {
      title: '打一场对决',
      body: '两条技巧正面对撞，系统按胜负给你排积分。',
      action: { label: '去对决', onClick: () => navigate('arena') },
    },
  ]

  return (
    <Card variant="filled" className="stack">
      <span className="md-typescale-title-medium">两步上手</span>

      {steps.map((step, index) => (
        <div key={step.title} className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
          <div
            style={{
              flex: '0 0 auto',
              width: 26,
              height: 26,
              borderRadius: '50%',
              display: 'grid',
              placeItems: 'center',
              background: 'var(--md-sys-color-surface-container-highest)',
              color: 'var(--md-sys-color-on-surface-variant)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            <span className="md-typescale-label-medium">{index + 1}</span>
          </div>
          <div className="stack" style={{ gap: 4, minWidth: 0 }}>
            <span className="md-typescale-title-small">{step.title}</span>
            <span className="md-typescale-body-small text-muted">{step.body}</span>
            <div style={{ marginTop: 4 }}>
              <Button variant="tonal" onClick={step.action.onClick}>
                {step.action.label}
              </Button>
            </div>
          </div>
        </div>
      ))}

      <div className="row" style={{ gap: 8 }}>
        <Button variant="text" onClick={app.finishOnboarding}>
          知道了，我自己看
        </Button>
      </div>
    </Card>
  )
}
