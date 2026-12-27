/**
 * 运行配置：全部来自环境变量，代码里不带任何部署地址。
 * ---------------------------------------------------------------------------
 * 开源/售卖版本必须做到「同一份代码能跑在任何人的库里」：
 * 数据库地址、anon key、人机验证 site key 都不许写死，缺了就在界面上明确报错。
 *
 *   VITE_DB_PROVIDER = postgrest | local | auto   （默认 auto）
 *   VITE_DB_URL      = PostgREST 兼容的 REST 根地址
 *                      缺省（auto + 未填）= 本地模式（数据存在浏览器里）
 *                      自建     : http://localhost:3000
 *   VITE_DB_KEY      = anon key（publishable，安全靠 RLS；service_role 绝不能放这里）
 *   VITE_DB_SECRET   = 可选。设了就会带上 x-app-secret 请求头（预留给自建网关做二次校验，
 *                      目前没有配套 SQL；单用户自托管请直接执行 db/security-postgrest.sql）
 *
 *   VITE_AUTH        = auto | supabase | none   （默认 auto）
 *                      auto：VITE_DB_URL 指向 *.supabase.co 时自动开启登录
 *                      none：明确不要登录（配合 db/security-supabase.sql 的匿名放行）
 *   VITE_AUTH_URL    = 可选。认证服务根地址，默认从 VITE_DB_URL 推导出
 *                      https://<项目>.supabase.co/auth/v1
 *
 *   VITE_TURNSTILE_SITE_KEY = Cloudflare Turnstile 的 site key（公开值）
 *                      未填 = 不渲染人机验证；服务端若仍要求校验会直接报错
 */

const env = (typeof import.meta !== 'undefined' && import.meta.env) || {}

function trimSlashes(url) {
  return String(url || '').trim().replace(/\/+$/, '')
}

export function readConfig() {
  const requested = String(env.VITE_DB_PROVIDER || 'auto').trim().toLowerCase()
  let base = trimSlashes(env.VITE_DB_URL)
  const key = String(env.VITE_DB_KEY || '').trim()
  const secret = String(env.VITE_DB_SECRET || '').trim()

  // 只填了 Supabase 项目地址时，自动补上 PostgREST 的路径
  if (/^https?:\/\/[^/]+\.supabase\.co$/i.test(base)) {
    base = `${base}/rest/v1`
  }

  const provider = requested === 'auto' ? (base ? 'postgrest' : 'local') : requested

  // 要直连数据库却没给地址 / key：别静默回落到本地模式，那会让「数据没存上」变成谜案
  let configError = null
  if (provider === 'postgrest' && !base) {
    configError = '没有配置数据库地址：构建时需要设置 VITE_DB_URL（见 .env.example）'
  } else if (provider === 'postgrest' && !key && /\.supabase\.co/i.test(base)) {
    // 自建 PostgREST 可以不开 JWT（单用户自托管），那种情况不需要 key；
    // 但 Supabase 一定需要 apikey，缺了必然 401，早点说清
    configError = '没有配置数据库 key：构建时需要设置 VITE_DB_KEY（见 .env.example）'
  }

  // ------------------------------------------------------------------ 认证
  const authMode = String(env.VITE_AUTH || 'auto').trim().toLowerCase()
  const explicitAuthBase = trimSlashes(env.VITE_AUTH_URL)

  // Supabase 的认证地址就是项目地址 + /auth/v1（GoTrue）
  function deriveAuthBase() {
    if (explicitAuthBase) return explicitAuthBase
    const m = /^(https?:\/\/[^/]+\.supabase\.co)(?:\/.*)?$/i.exec(base)
    return m ? `${m[1]}/auth/v1` : ''
  }

  const authBase = authMode === 'none' ? '' : deriveAuthBase()
  // 只有真的走数据库时才需要登录：本地模式没有服务端可挡，登录墙没有意义
  const authRequired = authMode !== 'none' && Boolean(authBase) && provider === 'postgrest'

  const afdianYearUrl = String(env.VITE_AFDIAN_YEAR_URL || '').trim()
  const afdianMonthUrl = String(env.VITE_AFDIAN_MONTH_URL || '').trim()
  // 爱发电主页：显式配置优先；没配就从月付方案链接反推（…/a/skillarena/plan → …/a/skillarena）
  const afdianHomeUrl =
    String(env.VITE_AFDIAN_HOME_URL || '').trim() || afdianMonthUrl.replace(/\/plan\/?$/, '')

  let authError = null
  if (authMode === 'supabase' && !authBase) {
    authError =
      'VITE_AUTH=supabase 但推导不出认证地址：请把 VITE_DB_URL 指向 https://<项目>.supabase.co/rest/v1，' +
      '或显式设置 VITE_AUTH_URL=https://<项目>.supabase.co/auth/v1'
  }

  return {
    provider,
    base,
    key,
    secret,
    requested,
    /** 配置层面的硬错误（缺地址/缺 key），界面会直接显示，不做静默降级 */
    error: configError,
    auth: {
      mode: authMode,
      base: authBase,
      required: authRequired,
      error: authError,
    },
    /**
     * 云端配置（PostgREST + GoTrue）。
     * 游客模式默认不用它；登录后按需切换过去。配了才算可用。
     */
    cloud: {
      available: Boolean(base) && (Boolean(key) || !/\.supabase\.co/i.test(base)),
      base,
      key,
      secret,
      authBase,
      authRequired: authMode !== 'none' && Boolean(authBase),
    },
    /** 爱发电购买链接（公开值；留空则套餐页不显示购买按钮） */
    billing: {
      homeUrl: afdianHomeUrl,
      yearUrl: afdianYearUrl,
      monthUrl: afdianMonthUrl,
    },
    /** 用来在界面上提示当前数据存在哪 */
    describe() {
      if (provider === 'local') return '本地模式（数据存在这台设备的浏览器里）'
      return `数据库模式（${base}）`
    },
  }
}

export const config = readConfig()