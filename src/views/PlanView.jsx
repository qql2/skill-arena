/**
 * 套餐与额度：当前套餐、用量、Pro 升级入口。
 * 支付方式：
 *   1. 支付宝「即刻收」站内支付（时长包：月付 ¥9.9 / 年卡 ¥88）——
 *      服务端生成购买入口，弹窗直接展示二维码（支持保存到相册），
 *      每 3 秒查一次权益；ALLOW 后自动变 Pro
 *   2. 爱发电（备用）：跳转购买 + 填订单号兑换，支付宝不可用时照常显示
 * 所有权益都由数据库额度触发器强制执行；这里只是展示与入口。
 */
import { useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { config } from '../db/config.js'
import { useApp, useAsync } from '../lib/store.jsx'
import { Button, Card, Dialog, LinearProgress, TextField } from '../ui/index.jsx'

const PLAN_LABEL = { free: 'Free', pro: 'Pro' }

const USAGE_ROWS = [
  { key: 'domains', label: '知识库', unit: '个' },
  { key: 'techniques', label: '技巧', unit: '条' },
  { key: 'images', label: '图片', unit: '张' },
]

const PERIOD_META = {
  YEAR: { periodLabel: '年卡', fallbackPrice: '¥88', suffix: '/ 年', cta: '开通年卡', renew: '续费年卡' },
  MONTH: { periodLabel: '月付', fallbackPrice: '¥9.9', suffix: '/ 月', cta: '开通月付', renew: '续费月付' },
}

function fmtDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
}

function openUrl(url) {
  if (!url) return
  window.open(url, '_blank', 'noopener,noreferrer')
}

const PHONE_UA_RE = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|OpenHarmony|ArkWeb/i

function isPhone() {
  if (typeof navigator === 'undefined') return false
  if (PHONE_UA_RE.test(navigator.userAgent || '')) return true
  // iPadOS 13+ 默认桌面 UA，用触点数区分
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1
}

// 支付宝返回的 purchase_url 是 alipays:// 链接：手机浏览器直接跳转拉起支付宝 App
function openAlipay(url) {
  if (url) window.location.href = url
}

function dataUrlToFile(dataUrl, filename) {
  const [head, b64] = String(dataUrl).split(',')
  const mime = /data:([^;]+)/.exec(head || '')?.[1] || 'image/png'
  const bin = atob(b64 || '')
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
  return new File([bytes], filename, { type: mime })
}

function downloadFile(dataUrl, filename) {
  const a = document.createElement('a')
  a.href = dataUrl
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
}

export default function PlanView() {
  const app = useApp()
  const { data: plan, loading, reload } = useAsync(
    () => app.db?.account?.myPlan?.() ?? Promise.resolve(null),
    [app.version],
  )
  const [orderNo, setOrderNo] = useState('')
  const [claiming, setClaiming] = useState(false)
  // undefined = 还在查；null/{ok:false} = 未配置或不可用
  const [catalog, setCatalog] = useState(undefined)
  const [starting, setStarting] = useState('')
  const [pay, setPay] = useState(null)
  const syncedRef = useRef(false)

  const { yearUrl, monthUrl } = config.billing || {}
  const isPro = plan?.plan === 'pro'

  // 查支付宝商品状态（失败/未配置都回落到爱发电）
  useEffect(() => {
    let alive = true
    const account = app.db?.account
    const fn = account?.vibePayCatalog
    if (typeof fn !== 'function') {
      setCatalog({ ok: false, configured: false })
      return undefined
    }
    fn.call(account)
      .then((res) => {
        if (!alive) return
        setCatalog(res && typeof res === 'object' ? res : { ok: false, configured: false })
      })
      .catch(() => {
        if (alive) setCatalog({ ok: false, configured: false })
      })
    return () => {
      alive = false
    }
  }, [app.db])

  // 从支付宝付款后回跳站内（callback_url=/#/plan）：挂载时查一次权益并同步
  useEffect(() => {
    if (syncedRef.current) return undefined
    syncedRef.current = true
    const account = app.db?.account
    const fn = account?.vibePayStatus
    if (typeof fn !== 'function') return undefined
    let alive = true
    fn.call(account)
      .then(async (res) => {
        if (!alive || res?.decision !== 'ALLOW') return
        await reload()
        app.bump()
      })
      .catch(() => {})
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 挂载只查一次，避免 bump 后重复触发
  }, [])

  const payKey = pay?.outRequestNo || ''
  const payState = pay?.state || ''
  const payExpireAt = pay?.expireAt || ''

  // 二维码弹窗打开期间：每 3 秒问一次服务端权益（没有异步通知，以 consult 为准）
  useEffect(() => {
    if (!payKey || payState !== 'waiting') return undefined
    let cancelled = false
    let stopped = false
    const tick = async () => {
      if (cancelled || stopped) return
      if (payExpireAt && Date.now() > new Date(payExpireAt).getTime()) {
        stopped = true
        setPay((p) =>
          p && p.outRequestNo === payKey
            ? { ...p, message: '二维码已过期，请关闭后重新获取' }
            : p,
        )
        return
      }
      try {
        const res = await app.db?.account?.vibePayStatus?.()
        if (cancelled || !res) return
        if (res.decision === 'ALLOW') {
          stopped = true
          setPay((p) =>
            p && p.outRequestNo === payKey
              ? { ...p, state: 'paid', proUntil: res.pro_until || null, unchanged: Boolean(res.unchanged) }
              : p,
          )
          app.toast(res.unchanged ? 'Pro 已生效，有效期没有变化' : 'Pro 已开通')
          await reload()
          app.bump()
        } else if (res.decision === 'DENY') {
          setPay((p) =>
            p && p.outRequestNo === payKey
              ? { ...p, message: '支付宝暂未返回可用权益，请稍候或关闭后重新扫码' }
              : p,
          )
        }
      } catch {
        // 网络抖动：忽略，下一轮继续（不因单次查询失败判定支付失败）
      }
    }
    // 从支付宝切回浏览器时计时器可能被挂起，回到前台立刻查一次
    const wake = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') tick()
    }
    tick()
    const timer = setInterval(tick, 3000)
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('focus', wake)
    window.addEventListener('pageshow', wake)
    return () => {
      cancelled = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('focus', wake)
      window.removeEventListener('pageshow', wake)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只跟当前订单号 / 状态 / 过期时间走
  }, [payKey, payState, payExpireAt])

  const alipayOn = Boolean(catalog?.ok && catalog?.capability_status === 'ENABLED')
  const options = Array.isArray(catalog?.charging_options) ? catalog.charging_options : []
  const skuFor = (period) => options.find((o) => o.duration_period === period && o.sku_id) || null

  const startPay = async (period) => {
    if (starting) return
    if (!app.db?.account?.vibePayPurchase) {
      app.toast('当前部署未接入支付宝收款', 'error')
      return
    }
    setStarting(period)
    try {
      const res = await app.db.account.vibePayPurchase(period)
      if (!res?.purchase_qr_code && !res?.purchase_url) {
        throw new Error('支付宝没有返回购买入口')
      }
      let qrDataUrl = ''
      if (res.purchase_qr_code) {
        try {
          qrDataUrl = await QRCode.toDataURL(res.purchase_qr_code, {
            width: 440,
            margin: 1,
            errorCorrectionLevel: 'M',
            color: { dark: '#101418', light: '#ffffff' },
          })
        } catch {
          qrDataUrl = ''
        }
      }
      setPay({
        period,
        outRequestNo: res.out_request_no || '',
        qrDataUrl,
        url: res.purchase_url || '',
        expireAt: res.expire_at || '',
        sku: res.sku || null,
        state: 'waiting',
        message: qrDataUrl ? '' : '二维码生成失败，请关闭后重试',
        proUntil: null,
      })
    } catch (err) {
      app.reportError(err, '创建支付宝订单失败')
    } finally {
      setStarting('')
    }
  }

  const closePay = () => setPay(null)

  // 单机也能付：把二维码存到相册，再用支付宝「扫一扫」从相册选图
  const saveQr = () => {
    if (!pay?.qrDataUrl) return
    const filename = `skill-arena-${String(pay.period || 'pro').toLowerCase()}.png`
    try {
      const file = dataUrlToFile(pay.qrDataUrl, filename)
      if (
        typeof navigator.share === 'function' &&
        typeof navigator.canShare === 'function' &&
        navigator.canShare({ files: [file] })
      ) {
        navigator.share({ files: [file] }).catch((err) => {
          if (err?.name !== 'AbortError') downloadFile(pay.qrDataUrl, filename)
        })
        return
      }
    } catch {
      // 分享不可用，走下载兜底
    }
    downloadFile(pay.qrDataUrl, filename)
  }

  const claim = async () => {
    const value = orderNo.trim()
    if (!value || claiming) return
    if (!app.db?.account?.claimAfdianOrder) {
      app.toast('登录后才能兑换', 'error')
      return
    }
    setClaiming(true)
    try {
      const res = await app.db.account.claimAfdianOrder(value)
      const days = Number(res?.days_added) || 0
      app.toast(
        res?.already_claimed
          ? '这笔订单已经兑换过了，Pro 有效期没有变化'
          : `Pro 已开通${days ? `，+${days} 天` : ''}`,
      )
      setOrderNo('')
      await reload()
      app.bump()
    } catch (err) {
      app.reportError(err, '兑换 Pro 失败')
    } finally {
      setClaiming(false)
    }
  }

  const renderTierButton = (period, variant) => {
    const meta = PERIOD_META[period]
    const sku = alipayOn ? skuFor(period) : null
    if (alipayOn && sku) {
      return (
        <Button
          variant={variant}
          loading={starting === period}
          disabled={Boolean(starting)}
          onClick={() => startPay(period)}
        >
          {starting === period
            ? '生成二维码…'
            : isPro
              ? meta.renew
              : meta.cta}
        </Button>
      )
    }
    const afdianUrl = period === 'YEAR' ? yearUrl : monthUrl
    if (afdianUrl) {
      return (
        <Button variant={variant} onClick={() => openUrl(afdianUrl)}>
          {isPro ? (period === 'YEAR' ? '续费年卡' : '续费月付') : period === 'YEAR' ? '开通年卡' : '开通月付'}
        </Button>
      )
    }
    if (catalog === undefined) {
      return (
        <Button variant={variant} disabled>
          读取支付方式…
        </Button>
      )
    }
    return <span className="hint">暂不可购买</span>
  }

  return (
    <div className="view plan-view">
      {loading && (
        <Card variant="outlined">
          <span className="hint">读取套餐信息中…</span>
        </Card>
      )}

      {!loading && !plan?.plan && (
        <Card variant="outlined">
          <h3 className="md-typescale-title-medium" style={{ margin: 0 }}>
            暂时不能在线开通
          </h3>
        </Card>
      )}

      {!loading && plan?.plan && (
        <Card variant="outlined" className="plan-current">
          <div className="plan-current__head">
            <div>
              <span className="hint">当前套餐</span>
              <h2 className="plan-current__name">
                {PLAN_LABEL[plan.plan] || plan.plan}
                {isPro && <span className="m3-badge m3-badge--ok">已开通</span>}
              </h2>
            </div>
            {isPro && (
              <div className="hint plan-current__until">
                {plan.pro_until ? `有效期至 ${fmtDate(plan.pro_until)}` : '长期有效'}
              </div>
            )}
          </div>

          <div className="plan-usage">
            {USAGE_ROWS.map((row) => {
              const used = Number(plan.usage?.[row.key]) || 0
              const max = Number(plan.limits?.[row.key]) || 0
              const ratio = max > 0 ? Math.min(1, used / max) : 0
              return (
                <div className="plan-usage__row" key={row.key}>
                  <div className="plan-usage__label">
                    <span>{row.label}</span>
                    <span className="hint">
                      {used} / {max} {row.unit}
                    </span>
                  </div>
                  <LinearProgress value={ratio} label={`${row.label}使用量`} />
                </div>
              )
            })}
          </div>
        </Card>
      )}

      {!loading && plan?.plan && (
        <div className="plan-grid">
          <Card variant="outlined" className="plan-tier">
            <div className="plan-tier__head">
              <h3 className="md-typescale-title-medium" style={{ margin: 0 }}>
                Pro 年卡
              </h3>
              <span className="m3-badge m3-badge--ok">推荐</span>
            </div>
            <div className="plan-price">
              <strong>{(alipayOn && skuFor('YEAR')?.price && `¥${skuFor('YEAR').price}`) || '¥88'}</strong>
              <span className="hint">/ 年</span>
            </div>
            <ul className="plan-benefits">
              <li>50 个知识库</li>
              <li>20000 条技巧</li>
              <li>2000 张图片</li>
              <li>AI 通道、每日备份</li>
            </ul>
            {renderTierButton('YEAR', 'filled')}
          </Card>

          <Card variant="outlined" className="plan-tier">
            <div className="plan-tier__head">
              <h3 className="md-typescale-title-medium" style={{ margin: 0 }}>
                Pro 月付
              </h3>
            </div>
            <div className="plan-price">
              <strong>{(alipayOn && skuFor('MONTH')?.price && `¥${skuFor('MONTH').price}`) || '¥9.9'}</strong>
              <span className="hint">/ 月</span>
            </div>
            <ul className="plan-benefits">
              <li>同样的全部权益</li>
              <li>按月付费，随时可停</li>
            </ul>
            {renderTierButton('MONTH', 'tonal')}
          </Card>
        </div>
      )}

      {!loading && plan?.plan && alipayOn && (yearUrl || monthUrl) && (
        <p className="hint plan-alt">
          其他方式：爱发电
          {yearUrl && (
            <button type="button" className="plan-alt__link" onClick={() => openUrl(yearUrl)}>
              年卡
            </button>
          )}
          {yearUrl && monthUrl && ' · '}
          {monthUrl && (
            <button type="button" className="plan-alt__link" onClick={() => openUrl(monthUrl)}>
              月付
            </button>
          )}
        </p>
      )}

      {!loading && plan?.plan && (
        <Card variant="outlined" className="plan-claim">
          <h3 className="md-typescale-title-medium" style={{ marginTop: 0 }}>
            用爱发电订单开通
          </h3>
          <div className="plan-claim__row">
            <TextField
              label="订单号"
              value={orderNo}
              onValueChange={setOrderNo}
              disabled={claiming || undefined}
            />
            <Button
              variant="filled"
              loading={claiming}
              disabled={!orderNo.trim() || claiming}
              onClick={claim}
            >
              {claiming ? '验证中…' : '开通'}
            </Button>
          </div>
        </Card>
      )}

      <Dialog
        open={Boolean(pay)}
        onClose={closePay}
        headline={
          pay?.state === 'paid'
            ? '开通成功'
            : `Pro ${PERIOD_META[pay?.period]?.periodLabel || ''}`
        }
        actions={
          pay ? (
            <Button variant="text" onClick={closePay}>
              {pay.state === 'paid' ? '完成' : '取消'}
            </Button>
          ) : null
        }
      >
        {pay?.state === 'paid' ? (
          <div className="plan-pay plan-pay--paid">
            <p className="md-typescale-body-large" style={{ margin: 0 }}>
              Pro 已开通{pay.proUntil ? `，有效期至 ${fmtDate(pay.proUntil)}` : ''}
            </p>
          </div>
        ) : (
          <div className="plan-pay">
            <div className="plan-pay__amount">
              <strong>{pay?.sku?.price ? `¥${pay.sku.price}` : PERIOD_META[pay?.period]?.fallbackPrice || ''}</strong>
            </div>
            {pay?.qrDataUrl ? (
              <img
                className="plan-pay__qr"
                src={pay.qrDataUrl}
                alt="支付宝付款二维码"
                width="220"
                height="220"
              />
            ) : (
              <span className="hint">二维码生成中…</span>
            )}
            {pay?.url && isPhone() && (
              <Button variant="filled" className="plan-pay__open" onClick={() => openAlipay(pay.url)}>
                打开支付宝付款
              </Button>
            )}
            {pay?.qrDataUrl && isPhone() && (
              <Button
                variant={pay?.url ? 'tonal' : 'filled'}
                className="plan-pay__open"
                onClick={saveQr}
              >
                保存二维码到相册
              </Button>
            )}
            {pay?.message && (
              <span className="hint plan-pay__error" role="status">
                {pay.message}
              </span>
            )}
          </div>
        )}
      </Dialog>
    </div>
  )
}
