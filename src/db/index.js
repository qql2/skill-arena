/**
 * 统一数据访问层（业务组件只认这一层）
 * ---------------------------------------------------------------------------
 * 界面里永远不会出现 supabase / neon / postgrest / localStorage 这些字眼，
 * 只调用 db.techniques.list()、db.ranking({...}) 这样的领域方法。
 *
 * 换数据库 = 改 .env 里的 VITE_DB_URL / VITE_DB_KEY，重新构建，代码零改动。
 */

import { config } from './config.js'
import { createAuthSession } from './auth.js'
import { createLocalProvider } from './providers/local.js'
import { createPostgrestProvider } from './providers/postgrest.js'
import { mergeLeaderboardRows, normalizeTagIds, scenarioKeyOf, sortLeaderboard } from './normalize.js'
import { objectPathFromUrl, techniqueImagePath } from './image-paths.js'

/**
 * 认证会话单例。
 * 只有「走数据库 + 配了认证地址」时才存在；本地模式没有服务端可挡，不做登录墙。
 */
let authSessionInstance = null
let authSessionError = null

export function getAuthSession() {
  if (!config.auth.required) return null
  if (authSessionError) return null
  if (!authSessionInstance) {
    try {
      authSessionInstance = createAuthSession({ base: config.auth.base, key: config.key })
    } catch (err) {
      authSessionError = err
      return null
    }
  }
  return authSessionInstance
}

export function getAuthError() {
  // 配置缺地址/缺 key 属于同一类「起不来」，共用这一条错误通道显示
  return config.error || config.auth.error || authSessionError
}

/** 用显式配置建 provider（便于测试 / 脚本复用） */
export function createProvider(cfg, auth = null, getDomainId = null) {
  if (cfg.provider === 'local') return createLocalProvider(getDomainId)
  if (cfg.provider === 'postgrest') {
    return createPostgrestProvider({ base: cfg.base, key: cfg.key, secret: cfg.secret, auth, getDomainId })
  }
  throw new Error(`未知的 provider：${cfg.provider}（可选 postgrest / local）`)
}

/** 把 provider 包装成领域接口 */
export function createDbFromConfig(cfg, { auth = null, getDomainId = null } = {}) {
  const provider = createProvider(cfg, auth, getDomainId)

  return {
    /** 'postgrest' | 'local' */
    provider: provider.name,
    /** 'database' | 'local' */
    mode: provider.mode,
    /** 开了登录墙吗（界面据此决定要不要先显示登录页） */
    requiresAuth: Boolean(auth),
    /** 界面上用来告诉用户数据存在哪 */
    describe:
      provider.mode === 'local'
        ? '本地模式（数据存在这台设备的浏览器里）'
        : `数据库模式（${provider.base}）`,
    base: provider.base,

    ping: () => provider.ping(),

    // ---------------------------------------------------------------- 知识库
    domains: {
      list: () => provider.listDomains(),
      create: (data) => provider.createDomain(data),
      update: (id, patch) => provider.updateDomain(id, patch),
    },

    // ------------------------------------------------------------------ 标签
    tags: {
      list: () => provider.listTags(),
      create: (tag) => provider.createTag(tag),
      update: (id, patch) => provider.updateTag(id, patch),
      remove: (id) => provider.removeTag(id),
      usage: () => provider.listTagUsage(),
    },

    // ------------------------------------------------------------------ 技巧
    techniques: {
      list: () => provider.listTechniques(),
      stats: () => provider.listTechniqueStats(),
      create: (data) => provider.createTechnique(data),
      update: (id, patch) => provider.updateTechnique(id, patch),
      remove: (id) => provider.removeTechnique(id),
      archive: (id) => provider.updateTechnique(id, { isActive: false }),
      restore: (id) => provider.updateTechnique(id, { isActive: true }),
      parts: () => provider.listParts(),
      setParts: (parentId, childIds) => provider.setParts(parentId, childIds),
    },

    /**
     * 图片上云（与 CLI 的 saa image-upload 同一个桶、同一路径、同一列）。
     * supported = false 表示当前后端没有对象存储（本地模式 / 自建 PostgREST），
     * 界面据此回落到「图只存在这台设备上」。
     */
    /**
     * 账户闸门（注册开关 / 新号限权）。
     * 后端没有这两个函数时给保守默认值：要求邀请码、不拦上传。
     */
    account: {
      signupConfig: () =>
        typeof provider.signupConfig === 'function'
          ? provider.signupConfig()
          : Promise.resolve({ invite_required: true, upload_lock_hours: 24 }),
      myLimits: () =>
        typeof provider.myLimits === 'function' ? provider.myLimits() : Promise.resolve(null),
      /** 套餐与用量（PostgREST 0017+）；本地模式 / 老库返回 null */
      myPlan: () =>
        typeof provider.myPlan === 'function' ? provider.myPlan() : Promise.resolve(null),
      /** 用爱发电订单号兑换 Pro（Pages Function 核单） */
      claimAfdianOrder: (orderNo) =>
        typeof provider.claimAfdianOrder === 'function'
          ? provider.claimAfdianOrder(orderNo)
          : Promise.reject(new Error('当前部署未接入在线兑换')),
      /** 支付宝即刻收商品状态与档位；未配置返回 null */
      vibePayCatalog: () =>
        typeof provider.vibePayCatalog === 'function'
          ? provider.vibePayCatalog()
          : Promise.resolve(null),
      /** 创建支付宝购买入口（站内二维码） */
      vibePayPurchase: (period) =>
        typeof provider.vibePayPurchase === 'function'
          ? provider.vibePayPurchase(period)
          : Promise.reject(new Error('当前部署未接入支付宝收款')),
      /** 查询并同步支付宝权益（ALLOW 时服务端写 pro_until） */
      vibePayStatus: () =>
        typeof provider.vibePayStatus === 'function'
          ? provider.vibePayStatus()
          : Promise.resolve(null),
      /** 首次进站建默认库（幂等）；本地模式没有这个概念，返回 null 即不展示引导 */
      ensureDefaultDomain: () =>
        typeof provider.ensureDefaultDomain === 'function'
          ? provider.ensureDefaultDomain()
          : Promise.resolve(null),
      finishOnboarding: () =>
        typeof provider.finishOnboarding === 'function'
          ? provider.finishOnboarding()
          : Promise.resolve(false),
    },

    images: {
      supported: Boolean(provider.supportsImages),

      /**
       * 上传技巧配图，返回公开 URL。
       * 旧对象路径不同（比如原来存的是 png、这次传的是 webp）就顺手删掉，
       * 免得桶里堆一堆没人引用的旧图；路径相同（同后缀覆盖）不动。
       */
      async uploadTechniqueImage(techniqueId, blob, contentType, previousUrl = '') {
        if (!provider.supportsImages) throw new Error('当前数据库不支持图片上云')

        // 新号限权：库层会拒（500 DatabaseError，读不出原因），先自查一次给准话
        const limits = await Promise.resolve(
          typeof provider.myLimits === 'function' ? provider.myLimits() : null,
        ).catch(() => null)
        if (limits?.upload_locked) {
          const hours = limits.lock_hours || 24
          const left = Math.max(1, Math.ceil((Number(limits.unlock_in_min) || 0) / 60))
          throw new Error(
            `新账号 ${hours} 小时内暂不能上传图片（防滥用），约 ${left} 小时后可用；先把技巧文字录完`,
          )
        }

        const path = techniqueImagePath(techniqueId, contentType)
        const url = await provider.uploadImage({ path, blob, contentType })
        const previousPath = previousUrl ? objectPathFromUrl(previousUrl) : ''
        if (previousPath && previousPath !== path) {
          try {
            await provider.removeImage({ path: previousPath })
          } catch {
            /* 旧对象清不掉不影响新图生效 */
          }
        }
        return url
      },

      /** 删掉公开 URL 指向的桶内对象（幂等；外链图床没有桶内对象，直接返回 false） */
      async removeImageByUrl(url) {
        const path = objectPathFromUrl(url)
        if (!path || !provider.supportsImages) return false
        try {
          return await provider.removeImage({ path })
        } catch {
          return false
        }
      },
    },

    // ------------------------------------------------------------------ 对战
    battles: {
      list: (opts) => provider.listBattles(opts),
      create: (payload) => provider.createBattle(payload),
      update: (id, patch) => provider.updateBattle(id, patch),
      remove: (id) => provider.removeBattle(id),
      /** 改判（a/b 互换），数据库触发器会自动重算该场景积分 */
      setResult: (id, result) => provider.updateBattle(id, { result }),
    },

    // ------------------------------------------------------------------ 统计
    scenarios: {
      stats: () => provider.listScenarioStats(),
    },

    /** 技巧×场景 积分键（搜索「实战来源」：该技巧在哪些场景存在过积分） */
    ratings: {
      scenarios: () => provider.listRatingScenarios(),
    },

    /**
     * 双败排除：「技巧 × 场景」的「都不适用」名单（历史数据，2026-11-26 起不再写入）。
     * 只影响抽取过滤（smart/rated/expected/random 四档跳过），不碰 battles/ratings。
     */
    excludedCombos: {
      list: () => provider.listExcludedCombos(),
      /** 一次排除多条（双败 = 两条一起），重复标记幂等 */
      add: (techniqueIds, scenarioKey) => provider.addExcludedCombos(techniqueIds, scenarioKey),
      /** 恢复单条 */
      remove: (techniqueId, scenarioKey) => provider.removeExcludedCombo(techniqueId, scenarioKey),
    },

    /**
     * 组合避让：「这一对技巧 × 这个场景」被判「比不出 / 都不行」的累计次数。
     * 抽卡按 1/(1+N) 保留概率降权（次数越多越难抽到），不写 battles、不动积分、不做硬排除。
     * 后来真判出胜负时，数据库触发器会自动清掉该对的计数。
     */
    pairFlags: {
      list: () => provider.listPairFlags(),
      /** 计数 +1，返回新次数（A/B 顺序无关） */
      bump: (techniqueAId, techniqueBId, scenarioKey) =>
        provider.bumpPairFlag(techniqueAId, techniqueBId, scenarioKey),
      /** 清除该对的计数（恢复抽取） */
      remove: (techniqueAId, techniqueBId, scenarioKey) =>
        provider.removePairFlag(techniqueAId, techniqueBId, scenarioKey),
    },

    /**
     * 积分榜（核心需求）
     *   tagIds             场景 = 标签组合
     *   includeSubScenarios true = 把「包含这些标签的更细场景」合并统计
     *   sortBy              'rating'（默认，积分高→低）| 'win_rate' | 'battles'
     */
    async leaderboard({ tagIds, includeSubScenarios = false, sortBy = 'rating' } = {}) {
      const normalized = normalizeTagIds(tagIds)
      if (!normalized.length) return []

      const rows = await provider.listStatRows(
        includeSubScenarios
          ? { containsTags: normalized }
          : { scenarioKey: scenarioKeyOf(normalized) },
      )
      const merged = includeSubScenarios ? mergeLeaderboardRows(rows) : rows
      return sortLeaderboard(merged, sortBy)
    },

    /** 场景键（界面展示、跳转用），与数据库触发器规则一致 */
    scenarioKeyOf,

    /**
     * 本域全部「场景 × 技巧」积分行（不分场景、不排序）。
     * 记忆卡（Anki）一次拉回后按场景分组取冠军/亚军，避免逐场景发请求。
     */
    leaderboardAll: () => provider.listLeaderboardAll(),

    /**
     * 站内复习（自建 SRS）。
     * 只存记忆状态，卡片内容每次由 buildAnkiModel() 现算 —— 冠军换人自动生效。
     */
    review: {
      cards: () => provider.listReviewCards(),
      saveCard: (row) => provider.saveReviewCard(row),
      log: (entry) => provider.addReviewLog(entry),
      logs: (opts) => provider.listReviewLogs(opts),
    },

    // ------------------------------------------------------------ 导出 / 导入
    exportAll: () => provider.exportAll(),
    importAll: (payload) => provider.importAll(payload),
    wipe: provider.wipe ? () => provider.wipe() : null,
  }
}

/** 按环境变量建（应用运行时走这条）；getDomainId = 当前知识库 id 的取值函数 */
export function createDb({ getDomainId = null } = {}) {
  return createDbFromConfig(config, { auth: getAuthSession(), getDomainId })
}

/** 环境配置（运行时判断云端是否可用、当前是不是游客模式都读它） */
export { config as dbConfig }

/** 浏览器本地库：免注册即可用，数据只在这台设备的 localStorage 里 */
export function createGuestDb({ getDomainId = null } = {}) {
  return createDbFromConfig(
    { ...config, provider: 'local', error: null, auth: { ...config.auth, required: false, error: null } },
    { auth: null, getDomainId },
  )
}

/** 云端库：登录之后用，走 PostgREST + GoTrue（没配云端则抛错，由调用方回退到本地） */
export function createCloudDb({ session = null, getDomainId = null } = {}) {
  if (!config.cloud.available) throw new Error('没有配置云端数据库（VITE_DB_URL / VITE_DB_KEY）')
  return createDbFromConfig(
    { ...config, provider: 'postgrest', error: null },
    { auth: session, getDomainId },
  )
}

export { BATTLE_RESULT, START_RATING, eloDelta, kFactor, dimScore, dimHitStats, pairKeyOf, pairAvoidKeepProb, pickTwo } from './normalize.js'