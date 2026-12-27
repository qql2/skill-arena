/**
 * 内置动作插画（公开版占位）。
 * ---------------------------------------------------------------------------
 * 公开仓库不附带任何具体领域的动作插画：插图与动作位由使用者在自己仓库里补。
 * 私有开发仓保留完整实现，发布时由 scripts/publish-public.sh 用本文件覆盖。
 */

export function ActionIllustration({ size = 128, className }) {
  return (
    <div
      className={className}
      style={{
        width: size,
        height: size,
        borderRadius: 12,
        border: '1px dashed var(--md-sys-color-outline-variant, #ccc)',
        display: 'grid',
        placeItems: 'center',
        fontSize: 12,
        opacity: 0.6,
      }}
      aria-hidden="true"
    >
      无配图
    </div>
  )
}

export default ActionIllustration
