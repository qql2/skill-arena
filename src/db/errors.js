/**
 * 把数据库 / 网络抛出来的英文错误翻译成能看懂的中文提示。
 *
 * 策略：能从错误信息里判断场景的就判断（例如外键约束名里带着 techniques / tags），
 * 判断不出来的用 code 给通用说法。这样调用方不需要传上下文也能得到准确的提示。
 */

const PG_MESSAGES = {
  '23502': '有必填字段没填',
  '23514': '数据不符合约束',
  '23503': '引用了不存在的记录',
  '23505': '已存在同样的记录',
  '42P01': '数据表不存在，请先在数据库里执行 db/schema.sql',
  '42703': '数据库里缺字段，请重新执行 db/schema.sql',
  '42501': '数据库拒绝了这次操作（权限或密钥不对）',
  PGRST116: '没有找到记录',
  PGRST202: '接口不存在，请确认 VITE_DB_URL 指向 PostgREST 根地址',
  PGRST301: '登录凭证无效或已过期',
}

export class DbError extends Error {
  constructor(message, { code, hint, status, cause } = {}) {
    super(message)
    this.name = 'DbError'
    this.code = code
    this.hint = hint
    this.status = status
    if (cause) this.cause = cause
  }
}

/**
 * 开了登录墙时，401 的成因完全不同（是登录过期，不是 key 配错），
 * 所以由 store 在启动时告诉这里一声。
 */
let authEnabled = false
export function setAuthEnabled(value) {
  authEnabled = Boolean(value)
}
export function isAuthEnabled() {
  return authEnabled
}

/** 把任意异常转成 DbError（含中文 message） */
export function toDbError(err, action) {
  if (err instanceof DbError) return err

  // fetch 本身失败：地址不对 / 断网 / CORS
  if (err instanceof TypeError || /fetch/i.test(String(err && err.message))) {
    return new DbError(
      `连不上数据库${action ? `（${action}）` : ''}。请检查 VITE_DB_URL 是否正确、网络是否可用。`,
      { code: 'NETWORK', cause: err },
    )
  }
  return new DbError(err?.message || '未知错误', { cause: err })
}

/** 根据错误内容和 code 给出贴合的说明 */
export function describeDbError(error, context = {}) {
  if (!error) return ''
  const code = error.code
  const raw = error.message || ''
  const hay = `${raw} ${error.hint || ''}`
  const action = context.action

  if (code === 'NETWORK') return raw

  // 登录墙模式下：401 基本只有一个含义 —— 会话失效
  if (authEnabled && (error.status === 401 || code === 'PGRST301')) {
    return '登录状态已失效，请重新登录。'
  }

  // 密钥 / 权限：PostgREST 与 PostgreSQL 的两种表现
  if (error.status === 401 || error.status === 403 || code === '42501') {
    if (authEnabled) {
      return (
        `${raw}\n` +
        '你已登录但数据库拒绝了这次操作：确认已经执行过 db/migrations/0003_tenant_rls.sql，' +
        '并且当前账号是该工作区的成员（workspace_members）。'
      )
    }
    return (
      `${raw}\n` +
      '检查：① VITE_DB_KEY 是否正确；② 单用户自托管是否执行过 db/security-postgrest.sql；' +
      '③ 多人共用的实例不要用单用户放行脚本，改走登录模式。'
    )
  }

  // 外键：从约束名 / 中文提示判断到底卡在哪
  if (code === '23503') {
    if (/applications_technique_id_fkey|technique|技巧/i.test(hay)) {
      return '这条技巧已经有应用记录，删掉会把历史一起弄丢。可以改成「归档」，历史记录会保留。'
    }
    if (/tag|标签/i.test(hay)) {
      return '场景里有不存在的标签，或者这个标签已经被记录用到（不能删除）。'
    }
    return `${PG_MESSAGES[23503]}：${raw}`
  }

  // 唯一约束
  if (code === '23505') {
    if (/techniques_name_uniq|technique|技巧/i.test(hay) || action === 'createTechnique') {
      return '已经有同名技巧了。'
    }
    if (/tag|标签/i.test(hay)) return '标签重复：显示名或标识已经被占用。'
    return `${PG_MESSAGES[23505]}：${raw}`
  }

  // 校验失败
  if (code === '23514') {
    if (/result/i.test(raw)) return '结果只能是成功或失败。'
    if (/标签/.test(raw) || /tag/i.test(raw)) return raw
    return `${PG_MESSAGES[23514]}：${raw}`
  }

  if (PG_MESSAGES[code]) {
    return `${PG_MESSAGES[code]}${raw ? `：${raw}` : ''}`
  }
  return raw || '操作失败'
}