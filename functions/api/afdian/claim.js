/**
 * POST /api/afdian/claim
 * 登录用户提交爱发电订单号 → 实时回查 → 绑定并开通 Pro。
 * 请求头：Authorization: Bearer <Supabase access token>
 * 请求体：{ order_no: "...", visitor_id?, utm?: { utm_source?, ... } }
 *   visitor_id / utm 只用于付费成功埋点（paid）的来源归因，可空、非法值丢弃。
 */
import { recordPaidEvent } from '../_analytics.js'
import {
  afdianQueryOrder,
  cleanOrderNo,
  findOrder,
  jsonResponse,
  supabaseRpc,
} from './_util.js'

function fail(status, message) {
  return jsonResponse({ ok: false, message }, status)
}

async function currentUser(env, token) {
  const base = String(env?.SUPABASE_URL || '').replace(/\/+$/, '')
  const key = env?.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !key) return null
  const res = await fetch(`${base}/auth/v1/user`, {
    headers: { apikey: key, Authorization: `Bearer ${token}` },
  })
  if (!res.ok) return null
  return res.json().catch(() => null)
}

export async function onRequestPost({ request, env }) {
  const auth = request.headers.get('Authorization') || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  if (!token) return fail(401, '请先登录后再兑换')

  const user = await currentUser(env, token)
  if (!user?.id) return fail(401, '登录状态已失效，请重新登录')

  let body = null
  try {
    body = await request.json()
  } catch {
    return fail(400, '请求格式不对')
  }
  const orderNo = cleanOrderNo(body?.order_no)
  if (!orderNo) return fail(400, '请输入正确的爱发电订单号')

  let query = null
  try {
    query = await afdianQueryOrder({ env, orderNo })
  } catch (err) {
    console.error('[afdian/claim] query failed', err?.message)
    return fail(502, '暂时查不到爱发电订单，请稍后再试')
  }

  const order = findOrder(query, orderNo)
  if (!order) return fail(404, '没有查到这笔订单，请核对订单号是否填错')
  if (Number(order.status) !== 2) return fail(400, '这笔订单还没有支付成功')

  try {
    const result = await supabaseRpc({
      env,
      fn: 'arena_afdian_claim_order',
      body: { p_order: order, p_user_id: user.id },
    })
    // 付费成功埋点（paid）：query-order 回查 status=2 且本次真的把订单绑到当前账号才算一次转化；
    // 重复点兑换（already_claimed=true）不再记，避免重复计数。失败只吞掉，不影响开通。
    if (result && result.ok !== false && result.already_claimed === false) {
      await recordPaidEvent({
        env,
        visitorId: body?.visitor_id,
        seed: orderNo,
        userId: user.id,
        utm: body?.utm,
        path: '#/plan',
        meta: {
          channel: 'afdian',
          order_id: orderNo,
          plan: 'pro',
          days_added: Number(result.days_added) || 0,
          title: String(order.title || ''),
          amount: Number(order.total_amount) || 0,
          source: 'claim',
        },
      })
    }
    return jsonResponse(result || { ok: true })
  } catch (err) {
    console.error('[afdian/claim] rpc failed', err?.message)
    const status = err?.status === 400 || err?.status === 409 ? 400 : 500
    return fail(status, err?.message || '开通失败，请稍后再试')
  }
}

export async function onRequestGet() {
  return jsonResponse({ ok: false, message: 'method not allowed' }, 405)
}
