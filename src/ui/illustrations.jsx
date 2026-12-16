/**
 * 内置动作插画（SVG 线稿）。
 * ---------------------------------------------------------------------------
 * 风格约束：120×120 画布、2.4 线宽、圆头圆角、纯描边无填充；
 * 人体用 currentColor（跟随明暗主题），球与轨迹用主题主色做唯一点缀。
 * 这是「可用的基线」，不是插画级精度 —— 每个动作位都能被用户自定义图片覆盖。
 */

const SW = 2.4

/** 球拍：给定中心与角度，画拍面 + 短柄 */
function Paddle({ x, y, rotate = 0 }) {
  return (
    <g transform={`translate(${x} ${y}) rotate(${rotate})`}>
      <ellipse cx="0" cy="0" rx="7.5" ry="9.5" />
      <path d="M0 9.5 L0 16" />
    </g>
  )
}

/** 球 + 弧线轨迹 */
function Ball({ x, y, from }) {
  return (
    <>
      <path
        d={`M${from[0]} ${from[1]} Q${(from[0] + x) / 2 - 6} ${(from[1] + y) / 2} ${x} ${y}`}
        stroke="var(--md-sys-color-primary)"
        strokeWidth="2"
        strokeDasharray="3 5"
        opacity="0.75"
      />
      <circle cx={x} cy={y} r="4.5" fill="var(--md-sys-color-primary)" stroke="none" />
    </>
  )
}

const SHAPES = {
  // 正手拉下旋：沉肩引拍在身后，向前上方摩擦
  'fh-loop': (
    <>
      <circle cx="80" cy="26" r="7" />
      <path d="M80 33 L76 62" />
      <path d="M76 62 L66 94 M76 62 L88 92" />
      <path d="M78 40 L60 50 L44 44" />
      <Paddle x={38} y={40} rotate={-28} />
      <Ball x={14} y={26} from={[34, 72]} />
    </>
  ),

  // 反手拉下旋：拍在身前，靠前臂外旋
  'bh-loop': (
    <>
      <circle cx="84" cy="26" r="7" />
      <path d="M84 33 L82 62" />
      <path d="M82 62 L72 94 M82 62 L94 92" />
      <path d="M82 42 L66 50 L52 44" />
      <Paddle x={46} y={40} rotate={-12} />
      <Ball x={28} y={26} from={[44, 72]} />
    </>
  ),

  // 正手攻球：拍面更平，轨迹更直
  'fh-drive': (
    <>
      <circle cx="80" cy="26" r="7" />
      <path d="M80 33 L76 62" />
      <path d="M76 62 L66 94 M76 62 L88 92" />
      <path d="M78 40 L60 46 L44 42" />
      <Paddle x={38} y={38} rotate={-52} />
      <Ball x={14} y={30} from={[34, 66]} />
    </>
  ),

  // 反手拨 / 撕：近台，动作幅度小
  'bh-drive': (
    <>
      <circle cx="84" cy="26" r="7" />
      <path d="M84 33 L82 62" />
      <path d="M82 62 L72 94 M82 62 L94 92" />
      <path d="M82 42 L68 46 L54 42" />
      <Paddle x={48} y={38} rotate={-36} />
      <Ball x={30} y={30} from={[46, 66]} />
    </>
  ),

  // 反手拧拉：拍在台内、拍头朝下拧起来
  'bh-flick': (
    <>
      <circle cx="84" cy="30" r="7" />
      <path d="M84 37 L82 64" />
      <path d="M82 64 L72 94 M82 64 L94 92" />
      <path d="M82 45 L66 56 L52 54" />
      <Paddle x={46} y={54} rotate={64} />
      <Ball x={26} y={24} from={[44, 58]} />
    </>
  ),

  // 推挑 / 搓球：台内短球，拍面立起
  push: (
    <>
      <circle cx="86" cy="28" r="7" />
      <path d="M86 35 L84 64" />
      <path d="M84 64 L74 94 M84 64 L96 92" />
      <path d="M84 44 L68 52 L54 50" />
      <Paddle x={48} y={50} rotate={-72} />
      <Ball x={26} y={36} from={[46, 56]} />
    </>
  ),

  // 发球：抛球 + 拍在下方
  serve: (
    <>
      <circle cx="80" cy="34" r="7" />
      <path d="M80 41 L78 68" />
      <path d="M78 68 L68 94 M78 68 L90 92" />
      <path d="M80 48 L64 54 L52 50" />
      <Paddle x={46} y={48} rotate={-60} />
      <Ball x={52} y={16} from={[50, 44]} />
    </>
  ),
}

/**
 * 动作插画。action 为空或未知时返回 null（宁可不显示，也不放占位图）。
 */
export function ActionIllustration({ action, size = 128, className }) {
  const shape = SHAPES[action]
  if (!shape) return null
  return (
    <svg
      viewBox="0 0 120 120"
      width={size}
      height={size}
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={SW}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {shape}
    </svg>
  )
}
