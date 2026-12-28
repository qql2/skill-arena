#!/usr/bin/env node
/**
 * 支付宝即刻收直连纯函数单测（不连网、不连库）：
 *   - RSA2 签名 / 验签：PKCS#8、PKCS#1、SPKI 公钥、环境变量里 \n 字面量
 *   - 公共参数签名串排序规则
 *   - 网关响应节点原始 JSON 串提取（嵌套 / 字符串里的大括号与引号）
 *   - 响应验签 + code 非 10000 抛错
 *   - Asia/Shanghai 时间格式化与解析
 *   - 档位字段清洗、回跳地址解析
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  AlipayError,
  alipayTimeToIso,
  beijingTimestamp,
  buildGatewayForm,
  buildSignContent,
  extractJsonNodeValue,
  parseAlipayTime,
  parseGatewayResponse,
  pkcs1PrivateToPkcs8,
  readVibePayConfig,
  resolveCallbackUrl,
  responseNodeKey,
  rsa2Sign,
  rsa2Verify,
  sanitizeChargingOptions,
} from '../functions/api/vibepay/_alipay.js'

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const pkcs8Pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
const pkcs1Pem = privateKey.export({ type: 'pkcs1', format: 'pem' })
const spkiPem = publicKey.export({ type: 'spki', format: 'pem' })

test('buildSignContent：去掉 sign 与空值，按 key 字典序拼接', () => {
  const content = buildSignContent({
    b: '2',
    a: '1',
    sign: 'ignore-me',
    empty: '',
    nil: null,
    undef: undefined,
    c: '中文 值',
  })
  assert.equal(content, 'a=1&b=2&c=中文 值')
})

test('RSA2 签名：PKCS#8 / PKCS#1 / 转义换行 都能签，Node crypto 验签通过', async () => {
  const message = 'app_id=2021000000000000&method=test&timestamp=2026-12-23 23:00:00'
  const expectedOk = (sig) =>
    crypto.verify('RSA-SHA256', Buffer.from(message, 'utf8'), publicKey, Buffer.from(sig, 'base64'))
  for (const pem of [pkcs8Pem, pkcs1Pem, pkcs8Pem.replace(/\n/g, '\\n')]) {
    const sig = await rsa2Sign(message, pem)
    assert.equal(expectedOk(sig), true)
  }
})

test('RSA2 验签：SPKI 公钥 + 篡改消息返回 false', async () => {
  const message = 'hello alipay'
  const sig = crypto.sign('RSA-SHA256', Buffer.from(message, 'utf8'), privateKey).toString('base64')
  assert.equal(await rsa2Verify(message, sig, spkiPem), true)
  assert.equal(await rsa2Verify(`${message}!`, sig, spkiPem), false)
  assert.equal(await rsa2Verify(message, 'not-base64-sig', spkiPem), false)
})

test('PKCS#1 私钥包装成 PKCS#8 后能被 WebCrypto 导入', async () => {
  const pkcs1 = pkcs1Pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  const der = Buffer.from(pkcs1, 'base64')
  const wrapped = Buffer.from(pkcs1PrivateToPkcs8(new Uint8Array(der)))
  assert.equal(wrapped[0], 0x30)
  const key = await crypto.subtle.importKey(
    'pkcs8',
    wrapped,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  assert.ok(key)
})

test('buildGatewayForm：公共参数齐全、biz_content 是 JSON 串、sign 可验证', async () => {
  const form = await buildGatewayForm({
    appId: '2021000000000000',
    privateKey: pkcs8Pem,
    method: 'alipay.aipay.nowpaydirect.charge.query',
    bizContent: { out_product_id: 'np_d_test' },
    timestamp: '2026-12-23 23:00:00',
  })
  assert.equal(form.app_id, '2021000000000000')
  assert.equal(form.method, 'alipay.aipay.nowpaydirect.charge.query')
  assert.equal(form.charset, 'UTF-8')
  assert.equal(form.sign_type, 'RSA2')
  assert.equal(form.version, '1.0')
  assert.equal(form.timestamp, '2026-12-23 23:00:00')
  assert.deepEqual(JSON.parse(form.biz_content), { out_product_id: 'np_d_test' })
  const content = buildSignContent(form)
  const ok = crypto.verify(
    'RSA-SHA256',
    Buffer.from(content, 'utf8'),
    publicKey,
    Buffer.from(form.sign, 'base64'),
  )
  assert.equal(ok, true)
})

test('extractJsonNodeValue：精确取节点原文（嵌套对象 / 字符串里含括号与引号）', () => {
  const raw =
    '{"alipay_aipay_nowpaydirect_purchase_consult_response":{"code":"10000","msg":"Success","decision":"ALLOW","note":"a{b}c \\"d\\"","nested":{"x":1}},"sign":"SIGN"}'
  const nodeRaw = extractJsonNodeValue(
    raw,
    'alipay_aipay_nowpaydirect_purchase_consult_response',
  )
  assert.ok(nodeRaw.startsWith('{"code":"10000"'))
  assert.ok(nodeRaw.endsWith('"nested":{"x":1}}'))
  assert.deepEqual(JSON.parse(nodeRaw).nested, { x: 1 })
  assert.equal(extractJsonNodeValue(raw, 'missing_response'), null)
  assert.equal(responseNodeKey('alipay.aipay.nowpaydirect.charge.query'), 'alipay_aipay_nowpaydirect_charge_query_response')
})

test('parseGatewayResponse：验签通过读业务字段；code 非 10000 抛 AlipayError', async () => {
  const method = 'alipay.aipay.nowpaydirect.purchase.consult'
  const nodeKey = responseNodeKey(method)
  const node = {
    code: '10000',
    msg: 'Success',
    decision: 'PURCHASE_REQUIRED',
    capability_status: 'ENABLED',
    purchase_qr_code: 'https://mobilecodec.alipay.com/show.htm?code=X',
  }
  const nodeRaw = JSON.stringify(node)
  const sign = crypto.sign('RSA-SHA256', Buffer.from(nodeRaw, 'utf8'), privateKey).toString('base64')
  const raw = `{"${nodeKey}":${nodeRaw},"sign":"${sign}"}`
  const parsed = await parseGatewayResponse(raw, method, spkiPem)
  assert.equal(parsed.decision, 'PURCHASE_REQUIRED')

  const bad = raw.replace('PURCHASE_REQUIRED', 'ALLOW')
  await assert.rejects(() => parseGatewayResponse(bad, method, spkiPem), /验签失败/)

  const errNode = JSON.stringify({ code: '40004', msg: 'Business Failed', sub_code: 'NOW_PAY_BINDING_INVALID', sub_msg: '商品未绑定' })
  const errSign = crypto.sign('RSA-SHA256', Buffer.from(errNode, 'utf8'), privateKey).toString('base64')
  const errRaw = `{"${nodeKey}":${errNode},"sign":"${errSign}"}`
  await assert.rejects(
    () => parseGatewayResponse(errRaw, method, spkiPem),
    (e) => e instanceof AlipayError && e.subCode === 'NOW_PAY_BINDING_INVALID' && e.code === '40004',
  )
})

test('Asia/Shanghai 时间：格式化与解析往返一致', () => {
  const fixed = new Date('2026-12-23T15:00:00Z')
  assert.equal(beijingTimestamp(fixed), '2026-12-23 23:00:00')
  assert.equal(alipayTimeToIso('2026-12-23 23:00:00'), '2026-12-23T15:00:00.000Z')
  assert.equal(parseAlipayTime('bad'), null)
  assert.equal(alipayTimeToIso(''), null)
})

test('sanitizeChargingOptions 只保留档位公开字段', () => {
  const list = sanitizeChargingOptions({
    charging_options: [
      {
        sku_id: 'S1',
        display_name: '月度使用包',
        price: '9.90',
        duration_period: 'MONTH',
        quota_amount: 1,
        internal_secret: 'x',
      },
    ],
    management_url: 'alipays://secret',
  })
  assert.deepEqual(list, [
    { sku_id: 'S1', display_name: '月度使用包', price: '9.90', duration_period: 'MONTH' },
  ])
})

test('resolveCallbackUrl：HTTPS 站点自动拼 /#/plan；HTTP 不传；显式配置优先', () => {
  assert.equal(
    resolveCallbackUrl({ url: 'https://arena.example.test/api/vibepay/purchase' }, {}),
    'https://arena.example.test/#/plan',
  )
  assert.equal(resolveCallbackUrl({ url: 'http://localhost:8788/api/vibepay/purchase' }, {}), '')
  assert.equal(
    resolveCallbackUrl({ url: 'https://arena.example.test/api/vibepay/purchase' }, { ALIPAY_CALLBACK_URL: 'https://x.test/back' }),
    'https://x.test/back',
  )
})

test('readVibePayConfig：缺变量名一一列全，齐全才 configured', () => {
  const empty = readVibePayConfig({})
  assert.equal(empty.configured, false)
  assert.deepEqual(empty.missing, [
    'ALIPAY_APP_ID',
    'ALIPAY_PRIVATE_KEY',
    'ALIPAY_PUBLIC_KEY',
    'ALIPAY_NOWPAY_PRODUCT_ID',
  ])
  const full = readVibePayConfig({
    ALIPAY_APP_ID: 'app',
    ALIPAY_PRIVATE_KEY: 'k\\nline',
    ALIPAY_PUBLIC_KEY: 'p',
    ALIPAY_NOWPAY_PRODUCT_ID: 'np_d_1',
  })
  assert.equal(full.configured, true)
  assert.equal(full.privateKey, 'k\nline')
  assert.equal(full.gateway, 'https://openapi.alipay.com/gateway.do')
})
