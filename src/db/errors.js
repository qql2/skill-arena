/**
 * 把数据库 / 网络抛出来的英文错误翻译成能看懂的中文提示。
 *
 * 原则：给用户的文案里不出现任何技术细节（变量名、SQL、迁移文件名、表名、报错码）。
 * 用户只需要知道「发生了什么、该点哪里」；排查用的原始错误留在 error.cause 里，
 * 由开发者在控制台看，不上界面。
 */

const PG_MESSAGES = {
  '23502': '有必填项没填',
  '23514': '填写的内容不符合要求',
  '23503': '这条记录还被别处引用着',
  '23505': '已经有一样的内容了',
  '42P01': '服务暂时不可用，请稍后再试',
  '42703': '服务暂时不可用，请稍后再试',
  '42501': '没有权限做这件事',
  PGRST116: '没有找到这条记录',
  PGRST202: '这个功能暂时不可用',
  PGRST301: '登录状态已过期，请重新登录',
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
export function toDbError(err, _action) {
  if (err instanceof DbError) return err

  // fetch 本身失败：断网 / 超时 / 服务暂时不可达
  if (err instanceof TypeError || /fetch/i.test(String(err && err.message))) {
    return new DbError('连不上服务器。检查一下网络，稍后再试。', {
      code: 'NETWORK',
      cause: err,
    })
  }
  return new DbError(err?.message || '出错了，请重试', { cause: err })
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
    return '登录状态已过期，请重新登录。'
  }

  // 密钥 / 权限：对用户只说没权限，配置问题留给控制台
  if (error.status === 401 || error.status === 403 || code === '42501') {
    if (authEnabled) return '没有权限做这次操作，或登录状态已过期。'
    return '没有权限做这次操作。'
  }

  // 外键：从约束名 / 中文提示判断到底卡在哪
  if (code === '23503') {
    if (/applications_technique_id_fkey|technique|技巧/i.test(hay)) {
      return '这条技巧已经有应用记录，删掉会把历史一起弄丢。可以改成「归档」，历史记录会保留。'
    }
    if (/tag|标签/i.test(hay)) {
      return '场景里有不存在的标签，或者这个标签已经被记录用到（不能删除）。'
    }
    return '这条记录还被别处引用着，删不掉。'
  }

  // 唯一约束
  if (code === '23505') {
    if (/techniques_name_uniq|technique|技巧/i.test(hay) || action === 'createTechnique') {
      return '已经有同名技巧了。'
    }
    if (/tag|标签/i.test(hay)) return '标签重复：显示名或标识已经被占用。'
    return '已经有一样的内容了。'
  }

  // 校验失败
  if (code === '23514') {
    if (/升级 Pro/.test(raw)) return raw
    if (/result/i.test(raw)) return '结果只能是成功或失败。'
    if (/标签/.test(raw) || /tag/i.test(raw)) return raw
    return '填写的内容不符合要求。'
  }

  if (PG_MESSAGES[code]) return PG_MESSAGES[code]

  // 接口层已经给出可读的业务文案（如「没有查到这笔订单，请核对订单号」）：直接透传。
  // 用通用兜底盖掉它，用户就只剩「出错了，请重试」这种不可行动的提示。
  const looksReadable = raw && /[\u4e00-\u9fa5]/.test(raw)
  const looksTechnical = /PGRST|relation|column|violates|duplicate key|syntax|JWT|permission denied|constraint|schema|invalid input/i.test(raw)
  if (looksReadable && !looksTechnical) return raw

  return '出错了，请重试'
}