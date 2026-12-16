/**
 * 图片压缩：场景封面、技巧配图共用同一套口径。
 * ---------------------------------------------------------------------------
 * 原图动辄几 MB，直接塞进 localStorage 很快撑爆配额，所以在浏览器里先等比缩到
 * 1200px 宽，再编成 WebP（回落 JPEG）。
 *
 * 两个出口：
 *   compressImageFile → dataURL（本地模式存 localStorage / 预览）
 *   compressImageBlob → Blob（数据库模式上传到对象存储）
 */

export const IMAGE_MAX_WIDTH = 1200
export const IMAGE_QUALITY = 0.82
/** 桶上限 5 MB（与 Storage 桶配置一致） */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024

/** 读文件 → 等比缩放 → 画到 canvas（只做缩放，编码交给调用方） */
async function drawScaled(file) {
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(1, IMAGE_MAX_WIDTH / bitmap.width)
  const w = Math.round(bitmap.width * scale)
  const h = Math.round(bitmap.height * scale)

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  ctx.drawImage(bitmap, 0, 0, w, h)
  bitmap.close?.()
  return { canvas, width: w, height: h }
}

/** 读文件 → 等比缩放 → 编码成 dataURL；优先 WebP，不支持时回落 JPEG */
export async function compressImageFile(file) {
  const { canvas, width, height } = await drawScaled(file)
  let dataUrl = canvas.toDataURL('image/webp', IMAGE_QUALITY)
  // 个别浏览器不支持 webp 编码会返回 png 头，此时回落 jpeg
  if (!dataUrl.startsWith('data:image/webp')) {
    dataUrl = canvas.toDataURL('image/jpeg', IMAGE_QUALITY)
  }
  return { dataUrl, width, height }
}

/**
 * 读文件 → 等比缩放 → WebP（回落 JPEG），出 Blob（上传用）+ dataURL（预览用）。
 * 上传走对象存储时用 Blob：dataURL 带 base64 头，白白多占三分之一体积。
 */
export async function compressImageBlob(file) {
  const { canvas, width, height } = await drawScaled(file)
  let contentType = 'image/webp'
  let dataUrl = canvas.toDataURL('image/webp', IMAGE_QUALITY)
  if (!dataUrl.startsWith('data:image/webp')) {
    contentType = 'image/jpeg'
    dataUrl = canvas.toDataURL('image/jpeg', IMAGE_QUALITY)
  }
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, contentType, IMAGE_QUALITY))
  if (!blob) throw new Error('图片编码失败')
  if (blob.size > IMAGE_MAX_BYTES) throw new Error('图片太大（超过 5 MB）')
  return {
    blob,
    dataUrl,
    contentType,
    ext: contentType === 'image/webp' ? 'webp' : 'jpg',
    width,
    height,
  }
}

/** dataURL → Blob（本机已有的图补传上云时用） */
export async function dataUrlToBlob(dataUrl) {
  const res = await fetch(dataUrl)
  const blob = await res.blob()
  if (!blob.size) throw new Error('图片读不出来')
  return blob
}
