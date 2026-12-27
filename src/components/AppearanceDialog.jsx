import { useEffect, useState } from 'react'
import { Button, Dialog, Icon, SegmentedButton } from '../ui/index.jsx'
import { M3_SCHEMES } from '../lib/m3schemes.js'
import { MODES, PALETTES, applyAppearance, readAppearance } from '../lib/appearance.js'

/**
 * 外观设置：Material You 色板 + 亮暗模式。
 * 选项点击即刻生效（所见即所选），关闭不需要额外确认。
 */
export function AppearanceDialog({ open, onClose }) {
  const [state, setState] = useState(readAppearance)

  // 每次打开都同步一次真实存储值，避免别处改过之后面板显示过期
  useEffect(() => {
    if (open) setState(readAppearance())
  }, [open])

  const pickPalette = (id) => {
    if (id === state.palette) return
    const next = applyAppearance({ palette: id, mode: state.mode }, { animate: true })
    setState(next)
  }

  const pickMode = (id) => {
    if (id === state.mode) return
    const next = applyAppearance({ palette: state.palette, mode: id }, { animate: true })
    setState(next)
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      headline="外观"
      actions={
        <Button variant="text" onClick={onClose}>
          完成
        </Button>
      }
    >
      <div className="stack">
        <section>
          <p className="md-typescale-label-large appearance__label">主题色</p>
          <div className="appearance__swatches">
            {PALETTES.map((p) => {
              const scheme = M3_SCHEMES[p.id]?.light
              const selected = state.palette === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  className="appearance__swatch"
                  aria-pressed={selected}
                  aria-label={p.name}
                  title={`${p.name} · ${p.hint}`}
                  style={{
                    '--swatch-a': scheme?.primary || p.hex,
                    '--swatch-b': scheme?.['primary-container'] || p.hex,
                  }}
                  onClick={() => pickPalette(p.id)}
                >
                  {selected && <Icon name="check" size={18} />}
                </button>
              )
            })}
          </div>
          <p className="md-typescale-body-small text-faint">
            {PALETTES.find((p) => p.id === state.palette)?.name || ''}
          </p>
        </section>

        <section>
          <p className="md-typescale-label-large appearance__label">亮度</p>
          <SegmentedButton value={state.mode} options={MODES} onChange={pickMode} />
        </section>

        <p className="md-typescale-body-small text-muted">
          配色按 Material You 的取色方式从来源色推导：主色、容器色与各级表面一起变，不是只换一个强调色。
        </p>
      </div>
    </Dialog>
  )
}
