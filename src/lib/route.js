/**
 * 地址 → 一级导航 的双向映射。
 * 「对决」是一个一级目的地，地址却分排行榜 / 对战两个子页：
 * 进这个目的地默认看排行榜，显式点「对战」才去 arena。
 */
export const DEFAULT_ROUTE_PATH = 'leaderboard'

const PRIMARY_IDS = ['review', 'arena', 'techniques', 'scenarios']

/** 地址属于哪个一级 Tab；leaderboard 与 arena 同属「对决」 */
export function primaryIdOf(path) {
  return path === 'leaderboard' ? 'arena' : path
}

/** 一级 Tab id → 默认地址；只有「对决」需要落到排行榜 */
export function primaryPathOf(id) {
  return id === 'arena' ? DEFAULT_ROUTE_PATH : id
}

export function isPrimaryId(id) {
  return PRIMARY_IDS.includes(id)
}
