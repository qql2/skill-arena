import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveScenarioArtwork } from '../src/lib/illustration.js'
import { BUILTIN_ART_DOMAIN } from '../src/lib/presets.js'

// 内置图库只在「预置了内置图库域」的构建里存在。同一份测试跑两种构建：
// 私有实例（有内置图库）与公开版（无内置图库），断言都不失效。
const WITH_BUILTIN_ART = BUILTIN_ART_DOMAIN != null

test('未知域不借用任何内置图（域内标签 id 会撞名）', () => {
  const r = resolveScenarioArtwork(['tag_3'], {}, 'kb_40ivfj')
  assert.equal(r.img, null)
  assert.equal(r.source, null)
})

test('未知域即使用了英文动作 id 也不串图', () => {
  const r = resolveScenarioArtwork(['serve'], {}, 'kb_40ivfj')
  assert.equal(r.img, null)
})

test('内置图库域的场景图正常命中', { skip: !WITH_BUILTIN_ART }, () => {
  const r = resolveScenarioArtwork(['tag_3'], {}, BUILTIN_ART_DOMAIN)
  assert.equal(r.img, '/illustrations/banner-push.webp')
  assert.equal(r.source, 'scene')
  assert.equal(r.wide, true)
})

test('没有内置图库的构建对任何域都不出图', { skip: WITH_BUILTIN_ART }, () => {
  for (const domainId of ['kb_demo1', 'demo', null]) {
    const r = resolveScenarioArtwork(['tag_3'], {}, domainId)
    assert.equal(r.img, null)
    assert.equal(r.source, null)
  }
})

test('用户自定义封面在任意域都生效', () => {
  const covers = { tag_3: 'https://example.com/cover.webp' }
  const r = resolveScenarioArtwork(['tag_3'], covers, 'kb_40ivfj')
  assert.equal(r.img, covers.tag_3)
  assert.equal(r.source, 'cover')
})
