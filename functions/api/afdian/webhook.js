/**
 * POST /api/afdian/webhook
 * 爱发电订单推送接收端。
 * 安全：推送本身无签名，只把它当“去回查”的信号 —— 永远用 query-order
 * 取到平台权威订单后才写库；伪造推送查不到订单，不会产生任何权益。
 * 响应：爱发电要求 JSON + HTTP 200 + {"ec":200,...}，否则会重试。
 */
import { lookupAfdianOrderUser, recordPaidEvent } from '../_analytics.js'
import {
  afdianQueryOrder,
  cleanOrderNo,
  findOrder,
  jsonResponse,
  parseWebhookOrder,
  supabaseRpc,
} from './_util.js'

export async function onRequestPost({ request, env }) {
  let order = null
  try {
    const text = await request.text()
    order = parseWebhookOrder(text)
  } catch {
    order = null
  }
  if (!order) return jsonResponse({ ec: 200, em: '' })

  const orderNo = cleanOrderNo(order.out_trade_no)
  if (!orderNo) return jsonResponse({ ec: 200, em: '' })

  try {
    // 不管推送里写了什么，都以平台 query-order 的结果为准
    const query = await afdianQueryOrder({ env, orderNo })
    const verified = findOrder(query, orderNo)
    if (!verified || Number(verified.status) !== 2) {
      return jsonResponse({ ec: 200, em: '' })
    }
    const result = await supabaseRpc({
      env,
      fn: 'arena_afdian_ingest_order',
      body: { p_order: verified },
    })
    // 付费成功埋点（paid）：回查 status=2 且留言邮箱命中、本次首次自动开通（already_claimed=false，
    // 且确实发放了天数）才记一条；重复推送时 ingest 返回 claimed=true / already_claimed=true，不重复记。
    // webhook 没有浏览器上下文：visitor_id 用 srv_<hash> 占位，user_id 回查订单已绑定的账号，utm 为空。
    if (
      result &&
      result.ok !== false &&
      result.already_claimed === false &&
      Number(result.days_added) > 0
    ) {
      const userId = await lookupAfdianOrderUser({ env, orderNo })
      await recordPaidEvent({
        env,
        visitorId: null,
        seed: orderNo,
        userId,
        utm: null,
        path: '#/plan',
        meta: {
          channel: 'afdian',
          order_id: orderNo,
          plan: 'pro',
          days_added: Number(result.days_added) || 0,
          title: String(verified.title || ''),
          amount: Number(verified.total_amount) || 0,
          source: 'webhook_auto_claim',
        },
      })
    }
    return jsonResponse({ ec: 200, em: '' })
  } catch (err) {
    console.error('[afdian/webhook] failed', err?.message)
    return jsonResponse({ ec: 500, em: 'retry' }, 500)
  }
}

export async function onRequestGet() {
  return jsonResponse({ ec: 405, em: 'method not allowed' }, 405)
}
