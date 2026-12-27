/**
 * 全局「正在处理」信号
 * ---------------------------------------------------------------------------
 * 数据库层每发起一个请求就 +1，结束 -1；界面顶部据此显示一条细进度条。
 * 点击后哪怕只是等网络，也立刻有反馈，不用每个按钮各写一套 loading。
 */

import { useSyncExternalStore } from 'react'

let pending = 0
const listeners = new Set()

const emit = () => {
  for (const fn of listeners) fn(pending)
}

export function beginActivity() {
  pending += 1
  emit()
}

export function endActivity() {
  pending = Math.max(0, pending - 1)
  emit()
}

function subscribe(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

const getSnapshot = () => pending

export function usePendingActivity() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}