/**
 * PostgREST provider
 * ---------------------------------------------------------------------------
 * Supabase、Neon Data API、自建 PostgREST 说的都是 PostgREST 协议，
 * 所以这里只用浏览器原生 fetch 实现一次，三家全部覆盖 —— 不需要装任何厂商 SDK。
 * 换数据库时只改环境变量里的 VITE_DB_URL / VITE_DB_KEY，业务代码一行不用动。
 */

import { DbError, toDbError } from '../errors.js'
import { mapLeaderboardRow } from '../normalize.js'
import { IMAGE_BUCKET } from '../image-paths.js'
import { beginActivity, endActivity } from '../../lib/activity.js'
import { readAttribution } from '../../lib/analytics.js'

export function createPostgrestProvider({ base, key, secret, auth = null, getDomainId = null }) {
  if (!base) throw new DbError('缺少 VITE_DB_URL')
  try {
    new URL(base)
  } catch {
    throw new DbError(`VITE_DB_URL 不是合法的地址：${base}`)
  }

  const baseHeaders = { 'Content-Type': 'application/json' }
  // Supabase 需要 apikey；自建 PostgREST / Neon 用 Authorization 就够，多带也无害
  if (key) {
    baseHeaders.apikey = key
    baseHeaders.Authorization = `Bearer ${key}`
  }
  // 可选：配合 db/security-hardened.sql 的密钥请求头
  if (secret) baseHeaders['x-app-secret'] = secret

  /**
   * 每次请求现取请求头。
   * 开了登录（auth）时 Authorization 用当前登录用户的 access token，而不是
   * 打包进前端的 anon key —— 数据库按 JWT 定角色，RLS 才拦得住。
   * 必须在「请求时」取：db 实例是模块加载时创建的，token 中途会变。
   */
  /**
   * 对象存储（Supabase Storage）与 PostgREST 同源不同路径：
   *   https://<项目>.supabase.co/rest/v1   ← PostgREST
   *   https://<项目>.supabase.co/storage/v1 ← Storage
   * 自建 PostgREST 没有 Storage，图片上云不可用（界面自动回落到「图只在本机」）。
   */
  const storageOrigin = /^(https?:\/\/[^/]+\.supabase\.co)/i.exec(base)?.[1] || ''
  const storageBase = storageOrigin ? `${storageOrigin}/storage/v1` : ''

  /** 桶内路径按段转义（与 CLI 的编码方式一致） */
  const encodeObjectPath = (path) => String(path || '').split('/').map(encodeURIComponent).join('/')

  /**
   * 公开 URL：桶是 public 的，<img> 直接出图。
   * 带 ?v=<时间戳>：同路径覆盖（同后缀）时，边缘缓存还攥着旧图，
   * 加版本号就是新地址 → 换图立刻可见（删除时也能立刻失效）。
   */
  const publicImageUrl = (path, version = Date.now()) =>
    `${storageBase}/object/public/${IMAGE_BUCKET}/${encodeObjectPath(path)}?v=${version}`

  /** Storage 报错 → 中文提示（RLS 拒绝最常见，说清楚原因比甩 HTTP 码有用） */
  async function storageError(res, path) {
    let message = ''
    try {
      const payload = await res.json()
      message = payload?.message || payload?.error || payload?.msg || ''
    } catch {
      /* 错误体不是 JSON，忽略 */
    }
    const text = message.toLowerCase()
    if (res.status === 401 || res.status === 403 || text.includes('row-level security')) {
      return new DbError('上传被拒：需要登录，且账号在白名单里才能写图片', {
        code: 'STORAGE_FORBIDDEN',
        status: res.status,
      })
    }
    if (res.status === 413 || text.includes('too large') || text.includes('exceeded')) {
      return new DbError('图片太大：桶上限 5 MB，换一张小一点的', {
        code: 'STORAGE_TOO_LARGE',
        status: res.status,
      })
    }
    return new DbError(`Storage HTTP ${res.status}${message ? `：${message}` : ''}`, {
      code: 'STORAGE_ERROR',
      status: res.status,
      hint: `object=${path}`,
    })
  }

  async function headersFor() {
    const headers = { ...baseHeaders }
    if (auth) {
      const token = await auth.getToken()
      if (token) headers.Authorization = `Bearer ${token}`
      else delete headers.Authorization // 没登录就别拿 anon key 去撞 RLS
    }
    return headers
  }

  /**
   * 调 Pages Function（支付宝即刻收）：浏览器只带当前登录用户的 access token，
   * 绝不带 service_role。非 2xx 或 ok:false 统一转成 DbError（带服务端中文提示）。
   */
  async function vibepayAuthed(path, { method = 'GET', body } = {}, fallbackLabel) {
    let token = ''
    if (auth) {
      try {
        token = await auth.getToken()
      } catch {
        token = ''
      }
    }
    if (!token) throw new DbError('请先登录后再操作', { status: 401 })
    let res
    try {
      res = await fetch(path, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          Authorization: `Bearer ${token}`,
        },
        body: body ? JSON.stringify(body) : undefined,
      })
    } catch (err) {
      throw new DbError('连不上支付宝服务，请检查网络后重试', { code: 'NETWORK', cause: err })
    }
    const text = await res.text()
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      // 非 JSON 响应（例如路由不存在返回 HTML）按空处理
    }
    if (!res.ok || payload?.ok === false) {
      const fallback =
        res.status === 404
          ? '当前部署还没有接入支付宝收款'
          : `${fallbackLabel}（HTTP ${res.status}）`
      throw new DbError(payload?.message || fallback, { status: res.status })
    }
    return payload
  }

  async function request(path, opts = {}) {
    // 顶部细进度条跟着真实请求走：点击后立即有反馈，不用每个按钮各写一套
    beginActivity()
    try {
      return await sendRequest(path, opts)
    } finally {
      endActivity()
    }
  }

  async function sendRequest(path, { method = 'GET', params, body, prefer } = {}) {
    const url = new URL(`${base}/${path}`)
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
    }

    const send = async () => {
      const headers = await headersFor()
      if (prefer) headers.Prefer = prefer
      return fetch(url.toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    }

    let res
    try {
      res = await send()
    } catch (err) {
      throw toDbError(err)
    }

    // access token 过期（Supabase 默认 1 小时）→ 刷新一次再重试原请求
    if (res.status === 401 && auth) {
      try {
        await auth.refreshNow()
        res = await send()
      } catch {
        /* refresh token 也失效了 → 下面按 401 处理 */
      }
      // 刷新之后仍然 401：会话确实无效，清掉，界面会回到登录页
      if (res.status === 401) auth.invalidate()
    }

    if (!res.ok) {
      let payload = null
      try {
        payload = await res.json()
      } catch {
        /* 错误体不是 JSON，忽略 */
      }
      throw new DbError(payload?.message || `HTTP ${res.status} ${res.statusText}`, {
        code: payload?.code,
        hint: payload?.hint || payload?.details,
        status: res.status,
      })
    }

    if (res.status === 204) return null
    const text = await res.text()
    return text ? JSON.parse(text) : null
  }

  const many = (rows) => rows || []

  /**
   * 降级判据只认「结构缺失」，不认「没权限」。
   * 教训（2026-11-26 Worker 验收）：早先 listPairFlags 用 /pair_flags|does not exist/ 宽匹配，
   * 会把 42501「permission denied for table pair_flags」和 role "anon" does not exist
   * 一起吞成空数组 —— 权限/配置错误变成「功能静默失效」，比报错更难查。
   * 42P01 = PG 表不存在；PGRST205 = PostgREST schema cache 找不到表；42703 = 列不存在。
   */
  const isMissingTable = (err) =>
    err?.code === '42P01' ||
    err?.code === 'PGRST205' ||
    /could not find the table/i.test(String(err?.message || ''))
  const isMissingColumn = (err) =>
    err?.code === '42703' || /column\s+[\w.]+\.\w+\s+does not exist/i.test(String(err?.message || ''))
  const one = (rows) => (Array.isArray(rows) ? rows[0] : rows) || null

  /**
   * 多知识库（domain）注入点。
   * 所有域内数据表的读写都在这一层自动带上 domain_id：
   *   · 读 = 过滤条件 domain_id=eq.X（表和视图都带 domain_id 列）
   *   · 写 = payload 里补 domain_id
   * 业务方法与界面完全不用感知「当前在哪个知识库」。
   * ratings / excluded_combos / technique_parts 没有域列，通过
   * techniques 嵌入资源过滤（PostgREST 按外键关系自动过滤）。
   */
  function domFilter() {
    const id = getDomainId ? getDomainId() : null
    return id ? { domain_id: `eq.${id}` } : {}
  }
  function domId() {
    return getDomainId ? getDomainId() : null
  }

  return {
    name: 'postgrest',
    mode: 'database',
    base,

    // ---------------------------------------------------------------- 连通性
    async ping() {
      await request('tags', { params: { select: 'id', limit: 1 } })
      return true
    },

    // ---------------------------------------------------------------- 图片上云
    /** 有没有对象存储（自建 PostgREST / 本地模式没有，界面据此回落本机存图） */
    supportsImages: Boolean(storageBase),

    /**
     * 上传图片到公开桶，返回公开 URL。
     * 浏览器只带登录用户的 access token：写入要过 Storage RLS
     * （authenticated + 邮箱白名单），匿名一律拒绝 —— 前端绝不带 service_role。
     * 路径与 CLI（saa image-upload）完全一致，所以人和 AI 写的是同一张图。
     */
    async uploadImage({ path, blob, contentType }) {
      if (!storageBase) throw new DbError('当前数据库不支持图片上云')
      const headers = await headersFor()
      delete headers['Content-Type'] // 原来给 REST 用的是 json，上传二进制要换成图片类型
      headers['Content-Type'] = contentType || 'image/webp'
      headers['x-upsert'] = 'true' // 同路径重复上传 = 覆盖，不堆积旧对象
      headers['cache-control'] = '31536000'
      let res
      try {
        res = await fetch(`${storageBase}/object/${IMAGE_BUCKET}/${encodeObjectPath(path)}`, {
          method: 'POST',
          headers,
          body: blob,
        })
      } catch (err) {
        throw toDbError(err)
      }
      if (!res.ok) throw await storageError(res, path)
      return publicImageUrl(path)
    },

    /** 删掉桶内对象（幂等：对象不存在也算成功） */
    async removeImage({ path }) {
      if (!storageBase || !path) return false
      const headers = await headersFor()
      // Storage 的 DELETE 不能带 application/json（没 body 时 Fastify 报
      // "Body cannot be empty when content-type is set to 'application/json'"）
      delete headers['Content-Type']
      let res
      try {
        res = await fetch(`${storageBase}/object/${IMAGE_BUCKET}/${encodeObjectPath(path)}`, {
          method: 'DELETE',
          headers,
        })
      } catch (err) {
        throw toDbError(err)
      }
      if (res.ok || res.status === 404) return true
      throw await storageError(res, path)
    },

    // ------------------------------------------------------------------ 标签
    async listTags() {
      const params = { order: 'sort_order.asc,label.asc', ...domFilter() }
      try {
        return many(
          await request('tags', { params: { select: 'id,label,grp,aliases,sort_order,created_at', ...params } }),
        )
      } catch (err) {
        // 线上库还没跑 db/schema.sql 的 aliases 列：降级读（搜索暂无别名，其他功能不受影响）
        if (!isMissingColumn(err)) throw err
        return many(
          await request('tags', { params: { select: 'id,label,grp,sort_order,created_at', ...params } }),
        )
      }
    },
    async createTag(tag) {
      return one(
        await request('tags', {
          method: 'POST',
          body: {
            domain_id: domId(),
            id: tag.id,
            label: tag.label,
            grp: tag.grp || '其他',
            aliases: tag.aliases || [],
            sort_order: tag.sortOrder ?? 100,
          },
          prefer: 'return=representation',
        }),
      )
    },
    async updateTag(id, patch) {
      // tags 主键是 (domain_id, id)：必须限定域，防止误改其他知识库的同 id 标签
      const body = {}
      if (patch.label !== undefined) body.label = patch.label
      if (patch.grp !== undefined) body.grp = patch.grp
      if (patch.aliases !== undefined) body.aliases = patch.aliases
      if (patch.sortOrder !== undefined) body.sort_order = patch.sortOrder
      return one(
        await request('tags', {
          method: 'PATCH',
          params: { id: `eq.${id}`, select: '*', ...domFilter() },
          body,
          prefer: 'return=representation',
        }),
      )
    },
    async removeTag(id) {
      await request('tags', { method: 'DELETE', params: { id: `eq.${id}`, ...domFilter() } })
    },

    // ------------------------------------------------------------------ 技巧
    async listTechniques() {
      return many(
        await request('techniques', {
          params: { select: '*', order: 'is_active.desc,created_at.desc', ...domFilter() },
        }),
      )
    },
    async listTechniqueStats() {
      return many(
        await request('technique_rating_stats', { params: { select: '*', ...domFilter() } }),
      )
    },
    async createTechnique({ name, detail, source, problem, expectedTags, note, imageUrl }) {
      return one(
        await request('techniques', {
          method: 'POST',
          body: {
            domain_id: domId(),
            name,
            detail: detail || null,
            source: source || null,
            problem: problem || null,
            expected_tags: expectedTags || [],
            ...(note ? { note } : {}), // techniques.note 列加好前留空不传，避免 PGRST204
            ...(imageUrl ? { image_url: imageUrl } : {}),
          },
          prefer: 'return=representation',
        }),
      )
    },
    async updateTechnique(id, patch) {
      const body = {}
      if (patch.name !== undefined) body.name = patch.name
      if (patch.detail !== undefined) body.detail = patch.detail
      if (patch.source !== undefined) body.source = patch.source
      if (patch.problem !== undefined) body.problem = patch.problem
      if (patch.note !== undefined && patch.note !== '') body.note = patch.note
      if (patch.expectedTags !== undefined) body.expected_tags = patch.expectedTags
      if (patch.imageUrl !== undefined) body.image_url = patch.imageUrl || null
      if (patch.isActive !== undefined) body.is_active = patch.isActive
      // 表上没有 moddatetime 触发器：应用是唯一编辑入口，这里程序化维护 updated_at（抽卡「最近」档依赖）
      body.updated_at = new Date().toISOString()
      return one(
        await request('techniques', {
          method: 'PATCH',
          params: { id: `eq.${id}`, select: '*' },
          body,
          prefer: 'return=representation',
        }),
      )
    },
    // -------------------------------------------------------------- 技巧组合
    async listParts() {
      // technique_parts 无域列：按父技巧的域过滤（嵌入 techniques，!inner 同步过滤行）
      const dom = domId()
      return many(
        await request('technique_parts', {
          params: {
            // parent_id 和 child_id 都指向 techniques，必须显式指定用父技巧那个外键
            select: `parent_id,child_id,note${
              dom ? ',techniques!technique_parts_parent_id_fkey!inner(domain_id)' : ''
            }`,
            ...(dom ? { 'techniques.domain_id': `eq.${dom}` } : {}),
          },
        }),
      )
    },
    async setParts(parentId, children) {
      // 先清空这个父技巧的组合，再写入新的（两步，非事务；个人使用足够）
      await request('technique_parts', { method: 'DELETE', params: { parent_id: `eq.${parentId}` } })
      const rows = (children || []).map((childId) => ({ parent_id: parentId, child_id: childId }))
      if (rows.length) {
        await request('technique_parts', { method: 'POST', body: rows, prefer: 'return=minimal' })
      }
    },

    async removeTechnique(id) {
      await request('techniques', { method: 'DELETE', params: { id: `eq.${id}` } })
    },

    // ---------------------------------------------------------------- 对战
    async listBattles({ techniqueId, opponentId, scenarioKey, containsTags, occurredFrom, occurredTo, limit, offset } = {}) {
      // 日期的上下界要写在同一个 and=(...) 里，否则同名列会互相覆盖
      const dateBounds = []
      if (occurredFrom) dateBounds.push(`occurred_on.gte.${occurredFrom}`)
      if (occurredTo) dateBounds.push(`occurred_on.lte.${occurredTo}`)

      // 对战双方任意一方是 techniqueId（PostgREST 的 or 查询）
      // 嵌套逻辑树内层操作符不带 =：and=(or(...),...)；顶层才写 or=(...)
      const orClause = techniqueId ? `or(a_id.eq.${techniqueId},b_id.eq.${techniqueId})` : undefined
      const andParts = []
      if (orClause) andParts.push(orClause)
      if (opponentId) {
        andParts.push(`or(a_id.eq.${opponentId},b_id.eq.${opponentId})`)
      }
      if (dateBounds.length) andParts.push(`(${dateBounds.join(',')})`)

      return many(
        await request('battles', {
          params: {
            select: '*,a:a_id(id,name),b:b_id(id,name)',
            order: 'occurred_on.desc,created_at.desc',
            limit,
            offset,
            scenario_key: scenarioKey ? `eq.${scenarioKey}` : undefined,
            // tag_ids 包含全部给定标签（PostgREST 数组包含操作符）
            tag_ids: containsTags && containsTags.length ? `cs.{${containsTags.join(',')}}` : undefined,
            // 多知识库：只看当前域的对战
            ...domFilter(),
            // 单个 or 条件直接顶层 or=(...)；多条件才嵌套 and=(...)
            and: andParts.length > 1 ? `(${andParts.join(',')})` : undefined,
            or: andParts.length === 1 ? `(${andParts[0].slice(3)})` : undefined,
          },
        }),
      )
    },
    async createBattle(payload) {
      const body = {
        domain_id: domId(),
        a_id: payload.techniqueAId,
        b_id: payload.techniqueBId,
        result: payload.result,
        tag_ids: payload.tagIds,
        occurred_on: payload.occurredOn || undefined,
        note: payload.note || null,
      }
      if (payload.id) body.id = payload.id
      return one(
        await request('battles', { method: 'POST', body, prefer: 'return=representation' }),
      )
    },
    async updateBattle(id, patch) {
      const body = {}
      if (patch.tagIds !== undefined) body.tag_ids = patch.tagIds
      if (patch.result !== undefined) body.result = patch.result
      if (patch.occurredOn !== undefined) body.occurred_on = patch.occurredOn
      if (patch.note !== undefined) body.note = patch.note
      return one(
        await request('battles', {
          method: 'PATCH',
          params: { id: `eq.${id}`, select: '*' },
          body,
          prefer: 'return=representation',
        }),
      )
    },
    async removeBattle(id) {
      await request('battles', { method: 'DELETE', params: { id: `eq.${id}` } })
    },

    // ---------------------------------------------------------------- 统计
    async listScenarioStats() {
      return many(
        await request('scenario_stats', {
          params: {
            select: '*',
            order: 'last_battle_on.desc.nullslast,battles.desc',
            ...domFilter(),
          },
        }),
      )
    },
    /** 技巧×场景 积分键（搜索「实战来源」+ 卡片「打过场景」：该技巧在哪些场景存在过积分）；量小，启动拉一次 */
    async listRatingScenarios() {
      // ratings 无域列：通过技巧归属过滤（嵌入 techniques，!inner 同步过滤行）
      const dom = domId()
      return many(
        await request('ratings', {
          params: {
            select: `technique_id,scenario_key,battles,wins,losses${dom ? ',techniques!inner(domain_id)' : ''}`,
            ...(dom ? { 'techniques.domain_id': `eq.${dom}` } : {}),
          },
        }),
      ).map((r) => ({
        techniqueId: r.technique_id,
        scenarioKey: r.scenario_key,
        battles: r.battles || 0,
        wins: r.wins || 0,
        losses: r.losses || 0,
      }))
    },
    async listTagUsage() {
      return many(await request('tag_usage_stats', { params: { select: '*', ...domFilter() } }))
    },
    /**
     * 排行榜原始行（场景 × 技巧，来自 ratings + techniques 视图）。
     *   scenarioKey  → 精确匹配某一个场景
     *   containsTags → 包含这些标签的所有更细场景（前端再合并）
     * 统一转成驼峰结构，和 local provider 保持完全一致。
     */
    async listStatRows({ scenarioKey, containsTags } = {}) {
      // 「含更细场景」：leaderboard 视图没有 tag_ids 列，
      // 先从 scenario_stats 拿到所有匹配的 scenario_key，再用 in= 查积分榜
      if (containsTags && containsTags.length) {
        const stats = many(
          await request('scenario_stats', {
            params: {
              select: 'scenario_key',
              tag_ids: `cs.{${containsTags.join(',')}}`,
              ...domFilter(),
            },
          }),
        )
        const keys = stats.map((s) => s.scenario_key)
        if (!keys.length) return []
        const inList = `(${keys.map((k) => `"${k}"`).join(',')})`
        return many(
          await request('leaderboard', {
            params: { select: '*', scenario_key: `in.${inList}`, ...domFilter() },
          }),
        ).map(mapLeaderboardRow)
      }
      return many(
        await request('leaderboard', {
          params: {
            select: '*',
            scenario_key: scenarioKey ? `eq.${scenarioKey}` : undefined,
            ...domFilter(),
          },
        }),
      ).map(mapLeaderboardRow)
    },

    /** 本域全部积分行（记忆卡用：一次拉回，前端按场景分组取冠军/亚军） */
    async listLeaderboardAll() {
      return many(
        await request('leaderboard', { params: { select: '*', ...domFilter() } }),
      ).map(mapLeaderboardRow)
    },

    // ------------------------------------------------------------ 双败排除
    /** 全量拉排除组合（表很小：每行 = 一条「技巧×场景不适用」的判断） */
    async listExcludedCombos() {
      // excluded_combos 无域列：通过技巧归属过滤（嵌入 techniques，!inner 同步过滤行）
      const dom = domId()
      return many(
        await request('excluded_combos', {
          params: {
            select: `technique_id,scenario_key,created_at${dom ? ',techniques!inner(domain_id)' : ''}`,
            order: 'created_at.desc',
            ...(dom ? { 'techniques.domain_id': `eq.${dom}` } : {}),
          },
        }),
      ).map((r) => ({ techniqueId: r.technique_id, scenarioKey: r.scenario_key, createdAt: r.created_at }))
    },
    /** 双败「都不适用」：一次排除两条；重复点幂等（主键冲突直接忽略） */
    async addExcludedCombos(techniqueIds, scenarioKey) {
      const rows = (techniqueIds || [])
        .filter(Boolean)
        .map((id) => ({ technique_id: id, scenario_key: scenarioKey }))
      if (!rows.length) return []
      return many(
        await request('excluded_combos', {
          method: 'POST',
          params: { on_conflict: 'technique_id,scenario_key' },
          body: rows,
          prefer: 'return=representation,resolution=ignore-duplicates',
        }),
      )
    },
    /** 恢复单条：从该场景的排除名单里移除一个技巧 */
    async removeExcludedCombo(techniqueId, scenarioKey) {
      await request('excluded_combos', {
        method: 'DELETE',
        params: { technique_id: `eq.${techniqueId}`, scenario_key: `eq.${scenarioKey}` },
      })
    },

    // ------------------------------------------------------------ 组合避让
    /** 全量拉避让计数（每行 = 一对技巧在某场景的累计次数）；表很小，启动拉一次 */
    async listPairFlags() {
      let rows
      try {
        rows = many(
          await request('pair_flags', {
            params: {
              select: 'a_id,b_id,scenario_key,skip_count,last_skip_at',
              order: 'skip_count.desc',
              ...domFilter(),
            },
          }),
        )
      } catch (err) {
        // 线上库还没建 pair_flags 表：降级为空，抽卡退化成纯轮转（不白屏）
        if (!isMissingTable(err)) throw err
        return []
      }
      return rows.map((r) => ({
        aId: r.a_id,
        bId: r.b_id,
        scenarioKey: r.scenario_key,
        skipCount: r.skip_count || 0,
        lastSkipAt: r.last_skip_at || null,
      }))
    },
    /** 计数 +1：一次 RPC 完成原子 upsert（查+增不可分开，否则连点会丢计数），返回新次数 */
    async bumpPairFlag(aId, bId, scenarioKey) {
      const res = await request('rpc/arena_bump_pair_flag', {
        method: 'POST',
        body: { p_a: aId, p_b: bId, p_scenario_key: scenarioKey },
      })
      return Number(res) || 1
    },
    /** 清除某一对的避让计数（恢复抽取；A/B 顺序无关） */
    async removePairFlag(aId, bId, scenarioKey) {
      const lo = aId < bId ? aId : bId
      const hi = aId < bId ? bId : aId
      await request('pair_flags', {
        method: 'DELETE',
        params: {
          a_id: `eq.${lo}`,
          b_id: `eq.${hi}`,
          scenario_key: `eq.${scenarioKey}`,
          ...domFilter(),
        },
      })
    },

    // ------------------------------------------------------------ 站内复习
    /** 本域全部卡片的记忆状态（量级 = 卡片数，直接全量拉） */
    async listReviewCards() {
      return many(
        await request('review_cards', {
          params: { select: '*', ...domFilter(), order: 'due.asc' },
        }),
      )
    },

    /** 评分后 upsert 一张卡（主键 domain_id + card_key） */
    async saveReviewCard(row) {
      const body = {
        domain_id: domId(),
        card_key: row.cardKey,
        kind: row.kind,
        front: row.front,
        back: row.back,
        sig: row.sig,
        due: row.due,
        stability: row.stability,
        difficulty: row.difficulty,
        elapsed_days: row.elapsedDays,
        scheduled_days: row.scheduledDays,
        learning_steps: row.learningSteps,
        reps: row.reps,
        lapses: row.lapses,
        state: row.state,
        last_review: row.lastReview,
        last_rating: row.lastRating,
      }
      return one(
        await request('review_cards', {
          method: 'POST',
          params: { on_conflict: 'domain_id,card_key' },
          body,
          prefer: 'resolution=merge-duplicates,return=representation',
        }),
      )
    },

    /** 一条评分流水（今日统计 / 准确率） */
    async addReviewLog(entry) {
      return request('review_logs', {
        method: 'POST',
        body: {
          domain_id: domId(),
          card_key: entry.cardKey,
          rating: entry.rating,
          state: entry.state,
          due: entry.due,
          stability: entry.stability,
          difficulty: entry.difficulty,
          scheduled_days: entry.scheduledDays,
          elapsed_days: entry.elapsedDays,
          reviewed_at: entry.reviewedAt,
        },
        prefer: 'return=minimal',
      })
    },

    async listReviewLogs({ since } = {}) {
      return many(
        await request('review_logs', {
          params: {
            select: '*',
            ...domFilter(),
            ...(since ? { reviewed_at: `gte.${since}` } : {}),
            order: 'reviewed_at.desc',
            limit: 2000,
          },
        }),
      )
    },

    // -------------------------------------------------------------- 知识库
    /** 域列表（带统计），切知识库与知识库页共用 */
    async listDomains() {
      return many(
        await request('domain_stats', {
          params: { select: '*', order: 'is_active.desc,sort_order.asc' },
        }),
      ).map((d) => ({
        id: d.domain_id,
        name: d.domain_name,
        emoji: d.emoji,
        description: d.description,
        sortOrder: d.sort_order,
        isActive: d.is_active,
        techniqueCount: d.technique_count || 0,
        battleCount: d.battle_count || 0,
        tagCount: d.tag_count || 0,
        lastBattleAt: d.last_battle_at,
      }))
    },
    async createDomain({ id, name, emoji, description, sortOrder }) {
      return one(
        await request('domains', {
          method: 'POST',
          body: {
            ...(id ? { id } : {}),
            name,
            emoji: emoji || '🏆',
            description: description || null,
            sort_order: sortOrder ?? 100,
          },
          prefer: 'return=representation',
        }),
      )
    },
    async updateDomain(id, patch) {
      const body = {}
      if (patch.name !== undefined) body.name = patch.name
      if (patch.emoji !== undefined) body.emoji = patch.emoji
      if (patch.description !== undefined) body.description = patch.description
      if (patch.sortOrder !== undefined) body.sort_order = patch.sortOrder
      if (patch.isActive !== undefined) body.is_active = patch.isActive
      return one(
        await request('domains', {
          method: 'PATCH',
          params: { id: `eq.${id}`, select: '*' },
          body,
          prefer: 'return=representation',
        }),
      )
    },

    // ------------------------------------------------------------ 导出 / 导入
    /**
     * 分页抓全表。
     * 必须分页：Supabase 的 PostgREST 默认 Max Rows = 1000，
     * 一次 GET 只会返回前 1000 行 —— 不分页的话备份会「静默少一截」。
     */
    async fetchAll(table, order) {
      const pageSize = 1000
      const rows = []
      for (let offset = 0; ; offset += pageSize) {
        const page = many(
          await request(table, { params: { select: '*', order, limit: pageSize, offset } }),
        )
        rows.push(...page)
        if (page.length < pageSize) break
        if (offset > 500000) break // 安全阀，防止意外死循环
      }
      return rows
    },

    /**
     * 注册页要不要邀请码。
     * 走数据库里的开关（app_settings.signup_invite_required），改一行就翻，不用重新部署。
     * 老库没有这个函数（42P01 / PGRST202）→ 按邀请制处理，宁可严。
     */
    async signupConfig() {
      try {
        const cfg = await request('rpc/arena_signup_config', { method: 'POST', body: {} })
        return cfg || { invite_required: true, upload_lock_hours: 24 }
      } catch {
        return { invite_required: true, upload_lock_hours: 24 }
      }
    },

    /** 当前账号的限额状态（新号禁传图 / 图片张数）；老库没有就返回 null */
    async myLimits() {
      try {
        return await request('rpc/arena_my_limits', { method: 'POST', body: {} })
      } catch {
        return null
      }
    },

    /** 当前工作区套餐与用量（0017 起）；老库没有这个函数就返回 null */
    async myPlan() {
      try {
        return await request('rpc/arena_my_plan', { method: 'POST', body: {} })
      } catch {
        return null
      }
    },

    /**
     * 用爱发电订单号兑换 Pro：走 Pages Function（/api/afdian/claim）核单，
     * 浏览器只带当前登录用户的 access token，绝不带 service_role。
     * 顺带 visitor_id / 首次 UTM 给服务端：核单成功后回填 paid 埋点的来源归因（可空）。
     */
    async claimAfdianOrder(orderNo) {
      let token = ''
      if (auth) {
        try {
          token = await auth.getToken()
        } catch {
          token = ''
        }
      }
      if (!token) throw new DbError('请先登录后再兑换', { status: 401 })
      let res
      try {
        res = await fetch('/api/afdian/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ order_no: String(orderNo || '').trim(), ...readAttribution() }),
        })
      } catch (err) {
        throw new DbError('连不上兑换服务，请检查网络后重试', { code: 'NETWORK', cause: err })
      }
      const text = await res.text()
      let payload = null
      try {
        payload = text ? JSON.parse(text) : null
      } catch {
        // 非 JSON 响应（例如路由不存在返回 HTML）按空处理
      }
      if (!res.ok || payload?.ok === false) {
        const fallback = res.status === 404 ? '当前部署还没有接入兑换接口' : `兑换失败（HTTP ${res.status}）`
        throw new DbError(payload?.message || fallback, { status: res.status })
      }
      return payload
    },

    /** 支付宝即刻收商品状态与档位（未配置凭据时返回 configured:false） */
    async vibePayCatalog() {
      try {
        const res = await fetch('/api/vibepay/catalog', { cache: 'no-store' })
        const text = await res.text()
        if (!text) return null
        try {
          return JSON.parse(text)
        } catch {
          return null
        }
      } catch {
        return null
      }
    },

    /**
     * 创建支付宝购买入口（站内二维码），period = MONTH | YEAR。
     * 顺带 visitor_id / 首次 UTM 存进服务端购买台账：核单成功后回填 paid 埋点的来源归因。
     */
    async vibePayPurchase(period) {
      return vibepayAuthed(
        '/api/vibepay/purchase',
        {
          method: 'POST',
          body: { period: String(period || '').toUpperCase(), ...readAttribution() },
        },
        '创建支付宝订单失败',
      )
    },

    /** 查询支付宝权益；ALLOW 时服务端会同步 workspaces.pro_until */
    async vibePayStatus() {
      return vibepayAuthed('/api/vibepay/status', { method: 'GET' }, '查询支付宝权益失败')
    },

    /**
     * 首次进站：确保工作区里有一个默认知识库（幂等，已有就不动）。
     * 返回 {domain_id, domain_name, created, needs_onboarding}；老库没这个函数就返回 null。
     */
    async ensureDefaultDomain() {
      try {
        return await request('rpc/arena_ensure_default_domain', { method: 'POST', body: {} })
      } catch {
        return null
      }
    },

    /** 关掉首次引导（记录 onboarding_done_at） */
    async finishOnboarding() {
      try {
        return await request('rpc/arena_finish_onboarding', { method: 'POST', body: {} })
      } catch {
        return false
      }
    },

    async exportAll() {
      const [domains, tags, techniques, technique_parts, battles, excluded_combos, pair_flags] = await Promise.all([
        this.fetchAll('domains', 'id'),
        this.fetchAll('tags', 'id'),
        this.fetchAll('techniques', 'id'),
        this.fetchAll('technique_parts', 'parent_id,child_id'),
        this.fetchAll('battles', 'id'),
        this.fetchAll('excluded_combos', 'created_at'),
        this.fetchAll('pair_flags', 'last_skip_at'),
      ])
      return {
        format: 'skillarena',
        version: 4, // v4：+ pair_flags（组合避让计数）、tags.aliases（标签别名）
        exportedAt: new Date().toISOString(),
        domains,
        tags,
        techniques,
        technique_parts,
        battles,
        excluded_combos,
        pair_flags,
      }
    },
    async importAll(payload) {
      const counts = {}
      // 域内数据表在写入时必须带 domain_id：本机（游客）那份数据里没有这一列，
      // 不补的话云端会按「标签不存在或属于其他知识库」直接拒收。domains 本身 id 就是域，不补。
      const domainScoped = new Set(['tags', 'techniques', 'battles', 'pair_flags'])
      const dom = domId()
      const steps = [
        ['domains', payload.domains, 'id'],
        ['tags', payload.tags, 'domain_id,id'],
        ['techniques', payload.techniques, 'id'],
        ['technique_parts', payload.technique_parts, 'parent_id,child_id'],
        ['battles', payload.battles, 'id'],
        ['excluded_combos', payload.excluded_combos, 'technique_id,scenario_key'],
        ['pair_flags', payload.pair_flags, 'domain_id,a_id,b_id,scenario_key'],
      ]
      for (const [table, rows, onConflict] of steps) {
        if (!rows || !rows.length) {
          counts[table] = 0
          continue
        }
        const body =
          dom && domainScoped.has(table)
            ? rows.map((r) => (r.domain_id ? r : { ...r, domain_id: dom }))
            : rows
        await request(table, {
          method: 'POST',
          params: { on_conflict: onConflict },
          body,
          prefer: 'return=minimal,resolution=merge-duplicates',
        })
        counts[table] = rows.length
      }
      return counts
    },
  }
}