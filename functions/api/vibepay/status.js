/**
 * GET /api/vibepay/status
 * 权益校验：以服务端重新查询 alipay.aipay.nowpaydirect.purchase.consult 为准。
 *   - decision=ALLOW → 把 valid_until（Asia/Shanghai）同步到 workspaces.pro_until
 *   - PURCHASE_REQUIRED → 尚未购买
 *   - DENY → 不放行
 * 没有异步通知：前端弹窗轮询本接口；用户从支付宝返回站内时套餐页挂载也会查一次。
 * 请求头：Authorization: Bearer <Supabase access token>
 */
import { jsonResponse, supabaseRpc } from '../afdian/_util.js'
import { recordPaidEvent } from '../_analytics.js'
import {
  alipayTimeToIso,
  bearerToken,
  callVibePay,
  claimVibepayPaidOrder,
  currentUser,
  readVibePayConfig,
  resolveCallbackUrl,
  sanitizeChargingOptions,
} from './_alipay.js'

function fail(status, message, extra = {}) {
  return jsonResponse({ ok: false, message, ...extra }, status)
}

export async function onRequestGet({ request, env }) {
  const token = bearerToken(request)
  if (!token) return fail(401, '请先登录')
  const user = await currentUser(env, token)
  if (!user?.id) return fail(401, '登录状态已失效，请重新登录')

  const cfg = readVibePayConfig(env)
  if (!cfg.configured) return fail(200, '支付宝收款尚未配置')

  const callbackUrl = resolveCallbackUrl(request, env)
  const biz = { out_product_id: cfg.productId, external_buyer_id: user.id }
  if (callbackUrl) biz.callback_url = callbackUrl

  let node
  try {
    node = await callVibePay({
      env,
      method: 'alipay.aipay.nowpaydirect.purchase.consult',
      bizContent: biz,
    })
  } catch (err) {
    console.error('[vibepay/status] purchase.consult failed', err?.message, err?.subCode || '')
    return fail(200, err?.message || '查询支付宝权益失败', { sub_code: err?.subCode || undefined })
  }

  const decision = String(node.decision || '')
  if (decision !== 'ALLOW') {
    return jsonResponse({
      ok: true,
      decision: decision || 'DENY',
      reason_code: String(node.reason_code || ''),
      capability_status: String(node.capability_status || ''),
      charging_options: sanitizeChargingOptions(node),
    })
  }

  const validUntil = alipayTimeToIso(node.valid_until)
  if (!validUntil) {
    console.error('[vibepay/status] ALLOW without valid_until', node.valid_until)
    return fail(200, '支付宝返回的权益缺少到期时间')
  }
  const validFrom = alipayTimeToIso(node.valid_from)

  let sync = null
  try {
    sync = await supabaseRpc({
      env,
      fn: 'arena_vibepay_sync',
      body: { p_user_id: user.id, p_valid_until: validUntil, p_valid_from: validFrom },
    })
  } catch (err) {
    console.error('[vibepay/status] sync rpc failed', err?.message)
    return fail(200, '支付宝权益同步到站点失败，请稍后重试')
  }

  // 付费成功埋点（paid）：以服务端重新 consult 得到 decision=ALLOW 为唯一可信点。
  //   · 只有本次真的延长了权益（unchanged=false）或已有更长期限（kept_longer）才可能是新付款
  //   · 去重：原子占用该用户最近一条未记过的购买台账（vibepay_purchases.paid_recorded_at），
  //     轮询多次 / 并发请求都只会记一条 paid；归因（visitor_id / utm_*）从台账回填
  //   · 埋点失败只记日志，不影响权益同步与响应
  if (!sync?.unchanged || sync?.kept_longer) {
    try {
      const order = await claimVibepayPaidOrder({ env, userId: user.id })
      if (order) {
        await recordPaidEvent({
          env,
          visitorId: order.visitor_id,
          seed: order.out_request_no || user.id,
          userId: user.id,
          utm: order,
          path: '#/plan',
          meta: {
            channel: 'vibepay',
            order_id: String(order.out_request_no || ''),
            plan: 'pro',
            period: String(order.duration_period || ''),
            sku_id: String(order.sku_id || ''),
            display_name: String(order.display_name || ''),
            price: order.price == null ? null : Number(order.price),
            valid_until: validUntil,
            workspace_id: String(sync?.workspace_id || ''),
            source: 'vibepay_status',
          },
        })
      } else {
        console.warn('[vibepay/status] no unrecorded purchase ledger row for paid event', user.id)
      }
    } catch (err) {
      console.error('[vibepay/status] paid analytics failed', err?.message)
    }
  }

  return jsonResponse({
    ok: true,
    decision: 'ALLOW',
    valid_from: validFrom,
    valid_until: validUntil,
    pro_until: sync?.pro_until || null,
    unchanged: Boolean(sync?.unchanged),
    kept_longer: Boolean(sync?.kept_longer),
  })
}

export async function onRequest() {
  return jsonResponse({ ok: false, message: 'method not allowed' }, 405)
}
