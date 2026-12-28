import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_ROUTE_PATH,
  isPrimaryId,
  primaryIdOf,
  primaryPathOf,
} from '../src/lib/route.js'

test('对决入口默认落排行榜', () => {
  assert.equal(DEFAULT_ROUTE_PATH, 'leaderboard')
  assert.equal(primaryPathOf('arena'), 'leaderboard')
})

test('显式 arena 地址仍属于对决 Tab', () => {
  assert.equal(primaryIdOf('arena'), 'arena')
  assert.equal(primaryIdOf('leaderboard'), 'arena')
})

test('其他一级 Tab 地址不变', () => {
  assert.equal(primaryPathOf('review'), 'review')
  assert.equal(primaryPathOf('techniques'), 'techniques')
  assert.equal(primaryIdOf('techniques'), 'techniques')
  assert.equal(isPrimaryId('leaderboard'), false)
  assert.equal(isPrimaryId('arena'), true)
})
