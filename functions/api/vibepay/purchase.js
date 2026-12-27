/**
 * POST /api/vibepay/purchase
 * 登录用户点「开通月付 / 开通年卡」→ 服务端生成支付宝购买入口：
 *   1. charge.query 取商品可售状态与档位（必须 ENABLED）
 *   2. 按 period=MONTH|YEAR 找到对应 sku_id
 *   3. purchase.create 以 external_buyer_id=auth.uid() 获取 purchase_url + purchase_qr_code
 * 请求头：Authorization: Bearer <Supabase access token>
 * 请求体：{ period: "MONTH" | "YEAR", visitor_id?, utm?: { utm_source?, ... } }
 *   归因字段只为付费转化埋点留档（写进 vibepay_purchases，全部可空、非法值丢弃）
 * 返回：{ ok, out_request_no, period, sku, purchase_url, purchase_qr_code, expire_at }
 */
import { jsonResponse } from '../afdian/_util.js'
import { attributionFrom } from '../_analytics.js'
import {
  alipayTimeToIso,
  bearerToken,
  callVibePay,
  currentUser,
  insertVibePayPurchase,
  readVibePayConfig,
  resolveCallbackUrl,
  sanitizeChargingOptions,
} from './_alipay.js'

const PERIODS = new Set(['MONTH', 'YEAR'])

function fail(status, message, extra = {}) {
  return jsonResponse({ ok: false, message, ...extra }, status)
}

function newRequestNo() {
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 16)
  return `vp_${Date.now().toString(36)}_${rand}`
}

export async function onRequestPost({ request, env }) {
  const token = bearerToken(request)
  if (!token) return fail(401, '请先登录后再购买')
  const user = await currentUser(env, token)
  if (!user?.id) return fail(401, '登录状态已失效，请重新登录')

  let body = null
  try {
    body = await request.json()
  } catch {
    return fail(400, '请求格式不对')
  }
  const period = String(body?.period || '').trim().toUpperCase()
  if (!PERIODS.has(period)) return fail(400, '不支持的套餐档位')

  const cfg = readVibePayConfig(env)
  if (!cfg.configured) return fail(200, '支付宝收款尚未配置')

  let catalog
  try {
    catalog = await callVibePay({
      env,
      method: 'alipay.aipay.nowpaydirect.charge.query',
      bizContent: { out_product_id: cfg.productId },
    })
  } catch (err) {
    console.error('[vibepay/purchase] charge.query failed', err?.message, err?.subCode || '')
    return fail(200, err?.message || '查询支付宝商品失败', { sub_code: err?.subCode || undefined })
  }
  if (String(catalog.capability_status) !== 'ENABLED') {
    return fail(409, `当前商品暂不可购买（${catalog.capability_status || '未知状态'}）`)
  }
  const sku = sanitizeChargingOptions(catalog).find((o) => o.duration_period === period && o.sku_id)
  if (!sku) return fail(409, '当前商品没有可售的对应档位')

  const outRequestNo = newRequestNo()
  const callbackUrl = resolveCallbackUrl(request, env)
  const biz = {
    out_request_no: outRequestNo,
    out_product_id: cfg.productId,
    external_buyer_id: user.id,
    sku_id: sku.sku_id,
  }
  if (callbackUrl) biz.callback_url = callbackUrl

  let created
  try {
    created = await callVibePay({
      env,
      method: 'alipay.aipay.nowpaydirect.purchase.create',
      bizContent: biz,
    })
  } catch (err) {
    console.error('[vibepay/purchase] purchase.create failed', err?.message, err?.subCode || '')
    return fail(200, err?.message || '创建支付宝订单失败', { sub_code: err?.subCode || undefined })
  }
  if (!created.purchase_qr_code && !created.purchase_url) {
    return fail(200, '支付宝没有返回购买入口')
  }

  const expireAt = alipayTimeToIso(created.expire_time)
  try {
    await insertVibePayPurchase({
      env,
      row: {
        out_request_no: outRequestNo,
        user_id: user.id,
        sku_id: sku.sku_id,
        duration_period: period,
        display_name: sku.display_name,
        price: sku.price || null,
        purchase_url: created.purchase_url || null,
        purchase_qr_code: created.purchase_qr_code || null,
        expire_time: expireAt,
        // 归因（0022）：下单时浏览器带来的 visitor_id / 首次 UTM；核单成功时回填 paid 事件
        ...attributionFrom(body),
      },
    })
  } catch (err) {
    // 台账只做留档，不阻断支付
    console.error('[vibepay/purchase] ledger insert failed', err?.message)
  }

  return jsonResponse({
    ok: true,
    out_request_no: outRequestNo,
    period,
    sku,
    purchase_url: created.purchase_url || '',
    purchase_qr_code: created.purchase_qr_code || '',
    expire_at: expireAt,
  })
}

export async function onRequest() {
  return jsonResponse({ ok: false, message: 'method not allowed' }, 405)
}
