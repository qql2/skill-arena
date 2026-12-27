/**
 * GET /api/vibepay/catalog
 * 查询即刻收商品收费能力与档位（alipay.aipay.nowpaydirect.charge.query）。
 * 未配置支付宝凭据时返回 configured=false（前端回落爱发电，不报错）。
 */
import { jsonResponse } from '../afdian/_util.js'
import {
  callVibePay,
  isVibePayConfigured,
  readVibePayConfig,
  sanitizeChargingOptions,
} from './_alipay.js'

export async function onRequestGet({ env }) {
  if (!isVibePayConfigured(env)) {
    return jsonResponse({ ok: false, configured: false, message: '支付宝收款尚未配置' })
  }
  const cfg = readVibePayConfig(env)
  try {
    const node = await callVibePay({
      env,
      method: 'alipay.aipay.nowpaydirect.charge.query',
      bizContent: { out_product_id: cfg.productId },
    })
    return jsonResponse({
      ok: true,
      configured: true,
      capability_status: String(node.capability_status || ''),
      billing_mode: String(node.billing_mode || ''),
      quota_unit: String(node.quota_unit || ''),
      product_name: String(node.product_name || ''),
      charging_options: sanitizeChargingOptions(node),
    })
  } catch (err) {
    console.error('[vibepay/catalog] failed', err?.message, err?.subCode || '')
    // 上游/商品未就绪统一回 200 + ok:false：避免 Cloudflare 自定义域把 5xx 替换成通用错误页，
    // 前端只需读 ok/capability_status 决定是否展示支付宝入口（否则自动回落爱发电）。
    return jsonResponse({
      ok: false,
      configured: true,
      message: err?.message || '查询支付宝商品失败',
      sub_code: err?.subCode || undefined,
    })
  }
}

export async function onRequest() {
  return jsonResponse({ ok: false, message: 'method not allowed' }, 405)
}
