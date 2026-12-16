/**
 * 顶栏知识库切换器：MD3 菜单按钮（替代原生 select，移动端同样有 48dp 触控区）。
 * 切换会清空界面数据并重新拉取（store.switchDomain → bump → reload）。
 */

import { useApp } from '../lib/store.jsx'
import { MenuButton } from '../ui/index.jsx'

export function DomainSwitcher({ navigate }) {
  const app = useApp()
  const domains = (app.domains || []).filter((d) => d.isActive)
  const current = app.currentDomain

  // 域还没加载出来时先渲染占位，避免顶栏跳动
  if (!app.domains) {
    return <span className="md-typescale-label-large text-faint">…</span>
  }

  return (
    <MenuButton
      label={current ? `${current.emoji} ${current.name}` : '选择知识库'}
      ariaLabel="切换知识库"
      items={domains.map((d) => ({
        id: d.id,
        label: `${d.emoji} ${d.name}`,
        selected: d.id === current?.id,
      }))}
      onSelect={(id) => {
        app.switchDomain(id)
        navigate('leaderboard')
      }}
    />
  )
}
