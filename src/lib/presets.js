/**
 * 预置内容（公开版）。
 * ---------------------------------------------------------------------------
 * 与私有开发仓同一份代码，仅本文件不同：公开版不带任何预置内容，因此
 * 开箱后是干净的空环境——标签、知识库、场景封面全部由使用者自己创建。
 *
 * 不要在这里添加任何具体领域的示例数据或示例图片。需要开箱即用的预置时，
 * 放在私有开发仓的同名文件里，公开仓保持为空。
 */

/* 不预置任何标签：使用者自己建。 */
export const BUILTIN_TAGS = []

/* 不带内置图库：动作位、图片清单全为空。 */
export const ACTIONS = {}
export const AI_IMAGES = {}
export const BANNER_IMAGES = {}
export const SCENE_IMAGES = {}

/** null = 不启用内置图库 */
export const BUILTIN_ART_DOMAIN = null

/** 无动作位可比对，恒返回 null（调用方据此回落到用户自定义封面或空态） */
export function resolveActionKey() {
  return null
}

/* -------------------------------------------------------------- 界面示例文案 */

/** 公开版不带任何具体领域示例，只说清楚该填什么。 */
export const UI_EXAMPLES = {
  newDomainPlaceholder: '给知识库起个名字',
  firstDomainHint: '建第一个吧：每个知识库有独立的技巧、场景和排行榜。',
  welcomeSuffix: '，每个库有独立的技巧、场景和排行榜。',
  emptyDomainSuffix: '，每个知识库有自己独立的技巧、场景和排行榜。',
  tagSearchHint: '搜索标签',
  tagAliasHint: '换个词试试；也可以在「场景」页给标签补别名。',
  mergeHint: '例：把某个场景下同类的技巧合并成一份榜（积分按场次加权平均）',
}
