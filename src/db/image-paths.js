/**
 * 图片在对象存储里的落位规则（网页与 CLI 同一套）
 * ---------------------------------------------------------------------------
 * 人（网页选图）和 AI（saa image-upload）写的是同一个桶、同一个路径、同一列，
 * 所以谁后写谁生效 —— 换设备、换浏览器看到的都是同一张图。
 *
 *   桶     skill-arena（public 读；写只给「登录 + 邮箱白名单」的用户）
 *   技巧   techniques/<uuid>/cover.<ext>
 *   知识库 domains/<domain_id>/cover.<ext>
 *
 * ext 跟 MIME 一一对应，和 agent-skill/saa/scripts/saa.mjs 的 MIME_EXT 保持一致。
 */

export const IMAGE_BUCKET = 'skill-arena'

export const MIME_EXT = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
}

/** 技巧配图的桶内对象路径（不含桶名） */
export function techniqueImagePath(techniqueId, contentType) {
  return `techniques/${techniqueId}/cover.${MIME_EXT[contentType] || 'webp'}`
}

/** 知识库封面的桶内对象路径（不含桶名） */
export function domainImagePath(domainId, contentType) {
  return `domains/${domainId}/cover.${MIME_EXT[contentType] || 'webp'}`
}

/**
 * 公开 URL → 桶内对象路径。
 * 不是本桶的地址（或外链图床）返回 null —— 那种图没有桶内对象可删。
 */
export function objectPathFromUrl(url, bucket = IMAGE_BUCKET) {
  const marker = `/object/public/${bucket}/`
  const at = String(url || '').indexOf(marker)
  if (at < 0) return null
  const raw = String(url).slice(at + marker.length).split('?')[0].split('#')[0]
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}
