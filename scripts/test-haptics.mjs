import test from 'node:test'
import assert from 'node:assert/strict'

import { hapticFeedback, hapticsSupported } from '../src/lib/haptics.js'

const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

function setNavigator(value) {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value,
  })
}

test.after(() => {
  if (original) Object.defineProperty(globalThis, 'navigator', original)
  else delete globalThis.navigator
})

test('支持环境：切 Tab 调用一次短振', () => {
  const calls = []
  setNavigator({ vibrate: (ms) => (calls.push(ms), true) })
  assert.equal(hapticsSupported(), true)
  assert.equal(hapticFeedback('tab'), true)
  assert.deepEqual(calls, [10])
})

test('不支持环境：静默返回 false，不抛异常', () => {
  setNavigator({})
  assert.equal(hapticsSupported(), false)
  assert.equal(hapticFeedback('tab'), false)
})

test('API 抛错：静默降级', () => {
  setNavigator({
    vibrate: () => {
      throw new Error('blocked')
    },
  })
  assert.equal(hapticFeedback('confirm'), false)
})

test('未知类型不触发震动', () => {
  const calls = []
  setNavigator({ vibrate: (ms) => (calls.push(ms), true) })
  assert.equal(hapticFeedback('ordinary-click'), false)
  assert.equal(calls.length, 0)
})
