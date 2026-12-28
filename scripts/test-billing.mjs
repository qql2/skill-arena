#!/usr/bin/env node
/**
 * 收费链路纯函数单测（不连网、不连库）：
 *   - MD5 与爱发电签名（官方文档示例 key）
 *   - webhook 请求体解析（JSON / form / 非订单）
 *   - 订单号清洗
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  buildSignedBody,
  cleanOrderNo,
  findOrder,
  md5,
  parseWebhookOrder,
} from '../functions/api/afdian/_util.js'
import {
  attributionFrom,
  buildPaidRow,
  cleanVisitorId,
  fallbackVisitorId,
  pickUtm,
  recordPaidEvent,
} from '../functions/api/_analytics.js'

test('md5 与 Node crypto 一致（含 UTF-8）', () => {
  for (const s of ['', 'a', 'abc', 'message digest', '中文测试', '20261217']) {
    assert.equal(md5(s), crypto.createHash('md5').update(s).digest('hex'))
  }
})

test('爱发电签名与官方文档示例一致', () => {
  const body = buildSignedBody({ token: '123', userId: 'abc', params: { a: 333 }, ts: 1624339905 })
  assert.deepEqual(body, {
    user_id: 'abc',
    params: '{"a":333}',
    ts: 1624339905,
    sign: 'a4acc28b81598b7e5d84ebdc3e91710c',
  })
})

test('webhook 订单解析：JSON 与 form 两种形态', () => {
  const order = { out_trade_no: '2026121700000000000000000001', status: 2, total_amount: '168.00' }
  const jsonBody = JSON.stringify({ ec: 200, data: { type: 'order', order } })
  assert.deepEqual(parseWebhookOrder(jsonBody), order)
  const formBody = new URLSearchParams({ data: JSON.stringify({ data: { type: 'order', order } }) }).toString()
  assert.deepEqual(parseWebhookOrder(formBody), order)
  assert.equal(parseWebhookOrder('not json'), null)
  assert.equal(parseWebhookOrder(JSON.stringify({ data: { type: 'other', order } })), null)
})

test('order 回查匹配只认完全相同订单号', () => {
  const payload = { data: { list: [{ out_trade_no: 'A1', status: 2 }] } }
  assert.equal(findOrder(payload, 'A1')?.status, 2)
  assert.equal(findOrder(payload, 'A10'), null)
  assert.equal(findOrder({ data: { list: {} } }, 'A1'), null)
})

test('订单号清洗', () => {
  assert.equal(cleanOrderNo(' 2026121700000000000000000001 '), '2026121700000000000000000001')
  assert.equal(cleanOrderNo('AF-2026_01'), 'AF-2026_01')
  assert.equal(cleanOrderNo('短'), '')
  assert.equal(cleanOrderNo('a b c d e f g h'), '')
  assert.equal(cleanOrderNo(''), '')
})

/* ------------------------------------------------------------------ paid 付费成功埋点 */

const VISITOR_RE = /^[A-Za-z0-9_-]{8,64}$/
const UID = '8b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d'
const ENV = { SUPABASE_URL: 'https://demo.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc-test-key' }

test('paid 行构造：合法 visitor_id 保留；缺失或非法回退 srv_<hash> 占位且满足正则 / 幂等', () => {
  const ok = buildPaidRow({ visitorId: '123e4567-e89b-42d3-a456-426614174000', seed: 'o1' })
  assert.equal(ok.visitor_id, '123e4567-e89b-42d3-a456-426614174000')
  assert.equal(ok.event, 'paid')
  assert.equal(ok.user_id, null)
  assert.equal(ok.referrer, null)
  assert.equal(ok.path, '#/plan')

  for (const bad of [null, '', 'short', 'has space inside', 'x'.repeat(65), '中文标识']) {
    assert.equal(cleanVisitorId(bad), null)
    const row = buildPaidRow({ visitorId: bad, seed: 'AF2026122700001' })
    assert.match(row.visitor_id, /^srv_[0-9a-f]{32}$/)
    assert.match(row.visitor_id, VISITOR_RE)
    assert.equal(row.visitor_id, fallbackVisitorId('AF2026122700001'))
    assert.equal(row.visitor_id, buildPaidRow({ visitorId: bad, seed: 'AF2026122700001' }).visitor_id)
  }
  // 非法字符的 visitor 不能漏进库里
  assert.equal(buildPaidRow({ visitorId: 'bad id with space' }).visitor_id, fallbackVisitorId('bad id with space'))
})

test('paid 行构造：utm 白名单截断、meta 只收短标量、user_id 只认 uuid', () => {
  const row = buildPaidRow({
    visitorId: 'visitor-0001',
    seed: 'o1',
    userId: UID,
    utm: {
      utm_source: ' bilibili ',
      utm_campaign: 'vid01',
      utm_term: 'x'.repeat(120),
      evil: 'drop',
    },
    meta: {
      channel: 'vibepay',
      order_id: 'vp_abc',
      plan: 'pro',
      days_added: 30,
      price: 9.9,
      ok: true,
      nothing: null,
      nested: { drop: 1 },
      title: 't'.repeat(300),
    },
  })
  assert.equal(row.user_id, UID)
  assert.equal(row.utm_source, 'bilibili')
  assert.equal(row.utm_campaign, 'vid01')
  assert.equal(row.utm_term.length, 80)
  assert.equal(row.utm_medium, null)
  assert.equal(row.evil, undefined)
  assert.deepEqual(row.meta, {
    channel: 'vibepay',
    order_id: 'vp_abc',
    plan: 'pro',
    days_added: 30,
    price: 9.9,
    ok: true,
    nothing: null,
    title: 't'.repeat(120),
  })
  // 非法 / 缺失 user_id 一律写 null（不让非 uuid 进库）
  assert.equal(buildPaidRow({ userId: 'not-a-uuid', seed: 'o1' }).user_id, null)
  assert.equal(buildPaidRow({ userId: '', seed: 'o1' }).user_id, null)
})

test('attributionFrom：只取合法 visitor_id 与白名单 utm，非法值丢弃', () => {
  assert.deepEqual(
    attributionFrom({
      period: 'MONTH',
      visitor_id: 'visitor-0001',
      utm: { utm_source: ' bilibili ', utm_campaign: 'c1', utm_medium: 9, extra: 'x' },
    }),
    {
      visitor_id: 'visitor-0001',
      utm_source: 'bilibili',
      utm_medium: null,
      utm_campaign: 'c1',
      utm_content: null,
      utm_term: null,
    },
  )
  assert.deepEqual(attributionFrom({ visitor_id: 'bad id with space' }), {
    visitor_id: null,
    utm_source: null,
    utm_medium: null,
    utm_campaign: null,
    utm_content: null,
    utm_term: null,
  })
  // 平铺形态（台账行）同样可解析
  assert.deepEqual(pickUtm({ utm_source: 'x', utm_term: 't'.repeat(100) }), {
    utm_source: 'x',
    utm_term: 't'.repeat(80),
  })
})

test('recordPaidEvent：缺配置 / 网络异常 / 非 2xx 都吞掉不抛（失败不影响支付主流程）', async () => {
  const origFetch = globalThis.fetch
  try {
    assert.equal(await recordPaidEvent({}), false)
    assert.equal(await recordPaidEvent({ env: { SUPABASE_URL: 'https://x.supabase.co' } }), false)
    globalThis.fetch = async () => {
      throw new Error('network down')
    }
    assert.equal(await recordPaidEvent({ env: ENV, seed: 'o1', meta: { channel: 'afdian' } }), false)
    globalThis.fetch = async () => new Response('boom', { status: 500 })
    assert.equal(await recordPaidEvent({ env: ENV, seed: 'o1', meta: { channel: 'afdian' } }), false)

    let seen = null
    globalThis.fetch = async (url, init) => {
      seen = { url, init }
      return new Response('', { status: 201 })
    }
    const ok = await recordPaidEvent({
      env: ENV,
      visitorId: 'visitor-0001',
      seed: 'vp_1',
      userId: UID,
      utm: { utm_source: 'bilibili' },
      meta: { channel: 'vibepay', order_id: 'vp_1', plan: 'pro', period: 'MONTH', price: 9.9 },
    })
    assert.equal(ok, true)
    assert.equal(seen.url, 'https://demo.supabase.co/rest/v1/analytics_events')
    assert.equal(seen.init.method, 'POST')
    assert.equal(seen.init.headers.apikey, 'svc-test-key')
    assert.equal(seen.init.headers.Authorization, 'Bearer svc-test-key')
    assert.equal(seen.init.headers.Prefer, 'return=minimal')
    const body = JSON.parse(seen.init.body)
    assert.equal(body.event, 'paid')
    assert.equal(body.visitor_id, 'visitor-0001')
    assert.equal(body.user_id, UID)
    assert.equal(body.utm_source, 'bilibili')
    assert.equal(body.utm_campaign, null)
    assert.deepEqual(body.meta, {
      channel: 'vibepay',
      order_id: 'vp_1',
      plan: 'pro',
      period: 'MONTH',
      price: 9.9,
    })
  } finally {
    globalThis.fetch = origFetch
  }
})
