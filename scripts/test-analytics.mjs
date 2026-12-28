import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildAnalyticsRow,
  CLIENT_EVENTS,
  EVENTS,
  readAttribution,
  SERVER_ONLY_EVENTS,
  utmFromSearch,
} from '../src/lib/analytics.js'

test('utmFromSearch：只取白名单字段、去空白、截 80 字符、忽略其他参数', () => {
  const utm = utmFromSearch('?utm_source=bilibili&utm_campaign=%E8%A7%86%E9%A2%911&foo=bar&utm_term=' + 'x'.repeat(120))
  assert.equal(utm.utm_source, 'bilibili')
  assert.equal(utm.utm_campaign, '视频1')
  assert.equal(utm.utm_term.length, 80)
  assert.equal(utm.foo, undefined)
  assert.equal(utm.utm_medium, undefined)
  assert.deepEqual(utmFromSearch(''), {})
  assert.deepEqual(utmFromSearch(undefined), {})
})

test('buildAnalyticsRow：合法输入拼成表行，domainId 归列不入 meta', () => {
  const row = buildAnalyticsRow({
    visitorId: '123e4567-e89b-42d3-a456-426614174000',
    event: 'battle_create',
    path: '#/arena',
    referrer: 'https://www.bilibili.com/video/BV1xx',
    utm: { utm_source: 'bilibili', utm_campaign: 'vid01' },
    props: { domainId: 'demo', source: 'form', ok: true, nested: { drop: 1 } },
  })
  assert.equal(row.visitor_id, '123e4567-e89b-42d3-a456-426614174000')
  assert.equal(row.event, 'battle_create')
  assert.equal(row.path, '#/arena')
  assert.equal(row.domain_id, 'demo')
  assert.equal(row.utm_source, 'bilibili')
  assert.equal(row.utm_campaign, 'vid01')
  assert.equal(row.utm_medium, null)
  assert.deepEqual(row.meta, { source: 'form', ok: true })
})

test('buildAnalyticsRow：非法事件名 / visitor_id 返回 null', () => {
  const base = { visitorId: 'visitor-0001', event: 'page_view' }
  assert.equal(buildAnalyticsRow({ ...base, event: 'Bad-Event' }), null)
  assert.equal(buildAnalyticsRow({ ...base, event: 'x' }), null)
  assert.equal(buildAnalyticsRow({ ...base, event: 'a'.repeat(41) }), null)
  assert.equal(buildAnalyticsRow({ ...base, visitorId: 'short' }), null)
  assert.equal(buildAnalyticsRow({ ...base, visitorId: 'bad id with space' }), null)
  assert.equal(buildAnalyticsRow({}), null)
})

test('buildAnalyticsRow：长文本被截断到列上限', () => {
  const row = buildAnalyticsRow({
    visitorId: 'visitor-0001',
    event: 'page_view',
    path: '/' + 'p'.repeat(400),
    referrer: 'r'.repeat(400),
    props: { note: 'n'.repeat(300) },
  })
  assert.equal(row.path.length, 200)
  assert.equal(row.referrer.length, 300)
  assert.equal(row.meta.note.length, 120)
})

test('事件清单：paid 只允许服务端写（前端事件清单里没有它，行构造本身仍合法）', () => {
  assert.ok(CLIENT_EVENTS.includes('page_view'))
  assert.ok(!CLIENT_EVENTS.includes('paid'))
  assert.deepEqual(SERVER_ONLY_EVENTS, ['paid'])
  assert.ok(EVENTS.includes('paid'))
  const row = buildAnalyticsRow({ visitorId: 'visitor-0001', event: 'paid', path: '#/plan' })
  assert.equal(row.event, 'paid')
  assert.equal(row.path, '#/plan')
})

test('readAttribution：下单 / 兑换带给服务端的 visitor_id 与首次 UTM', () => {
  const store = new Map()
  const prev = globalThis.window
  globalThis.window = {
    location: { search: '?utm_source=bilibili&utm_campaign=vid01&foo=bar' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  }
  try {
    const attr = readAttribution()
    assert.match(attr.visitor_id, /^[A-Za-z0-9_-]{8,64}$/)
    assert.equal(attr.utm.utm_source, 'bilibili')
    assert.equal(attr.utm.utm_campaign, 'vid01')
    assert.equal(attr.utm.foo, undefined)
    // 第二次没有 UTM 参数也记得首次触达；visitor_id 不变
    globalThis.window.location.search = ''
    const again = readAttribution()
    assert.equal(again.visitor_id, attr.visitor_id)
    assert.equal(again.utm.utm_source, 'bilibili')
  } finally {
    if (prev === undefined) delete globalThis.window
    else globalThis.window = prev
  }
})
