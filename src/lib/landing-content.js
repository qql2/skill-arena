/**
 * 首页公开落地页的单一文案来源（2026-12-27）
 * ---------------------------------------------------------------------------
 * 两个渲染端共用这一份内容，避免「静态页」和「React 落地页」文案漂移：
 *   · scripts/build-seo.mjs      —— 构建期静态 HTML（不跑 JS 的爬虫看到的）
 *   · src/views/LandingView.jsx  —— 未登录访客访问 `/` 时 React 直接渲染的首页
 * 链接目标记作 'demo' | 'guide' | 'login' | 'signup' | 'github'，由两端各自映射成 href。
 * 纯数据模块：不依赖浏览器 / Node API，可被 build 脚本与单测直接 import。
 */

export const LANDING_SITE_NAME = '技巧竞技场 · Skill Arena'

export const LANDING_HERO = {
  titleLines: ['哪个技巧真管用？', '让它们打一场。'],
  // 段落片段：字符串 = 普通文字；{ strong: true } = 加粗；{ to } = 站内/站外链接
  lead: [
    { text: '把任意领域的技巧两两放进具体场景对决，按 Elo 积分排出' },
    { text: '「在什么场景下，哪条技巧对你真正管用」', strong: true },
    { text: '。同一个问题有好几种做法时，不再靠感觉挑。' },
  ],
}

export const LANDING_CTAS = [
  { to: 'demo', label: '看示例（不用登录）', ghost: false },
  { to: 'login', label: '登录', ghost: true },
  { to: 'signup', label: '注册', ghost: true },
]

export const LANDING_STEPS_TITLE = '三步用法'

export const LANDING_STEPS = [
  {
    title: '① 记下做法',
    body: '把自己的做法一条条记成技巧：解决什么问题、具体怎么做、从哪来。',
  },
  {
    title: '② 放进场景',
    body: '挑几个具体场景（比如「久坐脖子僵」「接发球」）打标签——同一场景里的技巧才会相遇。',
  },
  {
    title: '③ 两两对决',
    body: '每次只比两条：这个场景下哪条更管用？胜者涨分，Elo 排名自动重算。',
  },
]

export const LANDING_FIELDS = {
  title: '适合哪些领域',
  lead: '只要「同一件事有好几种做法」，就能建一个知识库：',
  items: [
    '乒乓球 / 羽毛球技术',
    '健身与康复动作',
    '学习与记忆方法',
    '写作与表达套路',
    '工作流与效率工具',
    'AI 提示词写法',
    '做菜火候与步骤',
  ],
}

export const LANDING_FAQ_TITLE = '常见问题'

export const LANDING_FAQ = [
  {
    q: '技巧竞技场（Skill Arena）是什么？',
    a: [
      '一个「让技巧互相比」的排行工具：把技巧两两放进同一个具体场景对决，按 Elo 积分排高低，回答的是「什么场景下，哪条技巧真管用」。可以只用浏览器本地模式，也可以注册账号多设备同步。',
    ],
  },
  {
    q: '它和收藏夹、笔记软件有什么区别？',
    a: [
      '收藏夹只负责存，不告诉你哪条有用。这里每条技巧都要在具体场景里接受胜负检验：赢强的涨得多，赢弱的涨得少，换个场景排名重新算。',
    ],
  },
  {
    q: '要不要注册？',
    a: [
      '看示例不用登录（',
      { text: '示例技巧库', to: 'demo' },
      '）；想建自己的知识库、多设备同步时再用邮箱注册。数据按知识库隔离，别人看不到你库里的内容。',
    ],
  },
  {
    q: '能自己部署或接入 AI 助手吗？',
    a: [
      '能。项目以 AGPL-3.0 开源，可自托管；也带命令行工具与 Skill，AI 助手能像人一样抽对、当裁判记分、看积分榜。详见',
      { text: '使用说明', to: 'guide' },
      '。',
    ],
  },
]

export const LANDING_FOOTER = [
  { emoji: '🚀', text: '示例技巧库', to: 'demo' },
  { emoji: '📖', text: '使用说明', to: 'guide' },
  { emoji: '⭐', text: 'GitHub 开源（AGPL-3.0）', to: 'github' },
]
