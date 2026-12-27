/**
 * 场景封面设置：上传本地图片 / 填写图片链接 / 恢复默认。
 * ---------------------------------------------------------------------------
 * 面向通用设计：任何领域都可以给场景传自己的图，不必依赖内置图库。
 * 图片在浏览器里压到 1200px 宽再存 localStorage（WebP，回落 JPEG），
 * 避免把原图几 MB 塞进去撑爆配额。
 */

import { useRef, useState } from 'react'
import { Button, Dialog, TextField } from '../ui/index.jsx'
import { saveScenarioCover } from '../lib/illustration.js'
import { compressImageFile, IMAGE_MAX_WIDTH } from '../lib/image.js'


export function ScenarioCoverDialog({ open, onClose, scenarioKey, scenarioName, onSaved }) {
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef(null)

  const apply = (nextUrl) => {
    const next = saveScenarioCover(scenarioKey, nextUrl)
    // 存储失败（配额满）时 next 里不会有这张图，回读一次以真实结果为准
    if (nextUrl && next[scenarioKey] !== nextUrl) {
      setError('保存失败：浏览器存储空间不足，试试换张小一点的图片。')
      return false
    }
    onSaved?.(next)
    return true
  }

  const handleFile = async (file) => {
    if (!file) return
    setBusy(true)
    setError('')
    try {
      const { dataUrl } = await compressImageFile(file)
      if (apply(dataUrl)) {
        setUrl('')
        onClose()
      }
    } catch {
      setError('这张图片读不出来，换一张试试。')
    } finally {
      setBusy(false)
    }
  }

  const handleSaveUrl = () => {
    const trimmed = url.trim()
    if (!trimmed) return
    if (apply(trimmed)) {
      setUrl('')
      onClose()
    }
  }

  const handleReset = () => {
    apply('')
    onClose()
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      headline="场景封面"
      actions={
        <>
          <Button variant="text" onClick={handleReset}>
            恢复默认
          </Button>
          <Button variant="text" onClick={onClose}>
            取消
          </Button>
        </>
      }
    >
      <div className="stack">
        <p className="md-typescale-body-small text-faint" style={{ margin: 0 }}>
          给「{scenarioName}」换一张封面。不设置时按标签自动匹配内置插图。
        </p>

        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            handleFile(e.target.files?.[0])
            e.target.value = ''
          }}
        />

        <Button variant="filled" icon="add" disabled={busy} onClick={() => fileRef.current?.click()}>
          {busy ? '处理中…' : '从相册 / 文件选择'}
        </Button>

        <div className="row" style={{ gap: 12, alignItems: 'flex-end' }}>
          <TextField
            label="或填写图片链接"
            value={url}
            onValueChange={setUrl}
            placeholder="https://…"
            style={{ flex: 1, minWidth: 0 }}
          />
          <Button variant="tonal" disabled={!url.trim()} onClick={handleSaveUrl}>
            使用
          </Button>
        </div>

        {error && (
          <p className="md-typescale-body-small" style={{ margin: 0, color: 'var(--md-sys-color-error)' }}>
            {error}
          </p>
        )}

        <p className="md-typescale-body-small text-faint" style={{ margin: 0 }}>
          本地图片会压缩到 {IMAGE_MAX_WIDTH}px 宽后存在这台设备上，不会上传到服务器。
        </p>
      </div>
    </Dialog>
  )
}
