import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { useApp } from '../lib/store.jsx'
import { AutoGrowTextArea, Button, TextArea, TextField } from '../ui/index.jsx'
import { TagSelector } from './TagSelector.jsx'
import { TagFormDialog } from './TagFormDialog.jsx'
import { ComposeEditorModal } from './ComposeEditorModal.jsx'
import { tagGroupsOf } from '../lib/tag-groups.js'
import { loadTechniqueImages, saveTechniqueImage } from '../lib/technique-images.js'
import { compressImageBlob, dataUrlToBlob, IMAGE_MAX_WIDTH } from '../lib/image.js'

/**
 * 技巧表单。
 * - hideActions：full-screen dialog 里由顶栏承担主操作，表单内不再重复按钮
 * - submitRef：把提交函数暴露给顶栏按钮
 * - onCanSubmitChange：把「能否提交」同步给顶栏，用于按钮禁用态
 */
export const TechniqueForm = forwardRef(function TechniqueForm(
  { initial, onSubmit, onCancel, submitLabel, hideActions = false, onCanSubmitChange },
  ref,
) {
  const app = useApp()
  const [name, setName] = useState(initial?.name || '')
  const [detail, setDetail] = useState(initial?.detail || '')
  const [problem, setProblem] = useState(initial?.problem || '')
  const [source, setSource] = useState(initial?.source || '')
  const [note, setNote] = useState(initial?.note || '')
  const [expectedTags, setExpectedTags] = useState(initial?.expected_tags || [])

  // 标签弹窗：直接在当前表单里建标签，不打断正在填的技巧。
  const [tagDialogOpen, setTagDialogOpen] = useState(false)
  // —— 组合字段：编辑已有技巧时可直接改成分（原来的「快速组合弹窗」已并入这里）——
  const [partsOpen, setPartsOpen] = useState(false)
  const partIds = useMemo(
    () => (app.parts || []).filter((p) => p.parent_id === initial?.id).map((p) => p.child_id),
    [app.parts, initial?.id],
  )
  const saveParts = async (ids) => {
    if (!initial?.id) return
    try {
      await app.db.techniques.setParts(initial.id, ids)
      app.toast(ids.length ? `组合已更新（${ids.length} 条成分）` : '已清空组合成分', 'success')
      setPartsOpen(false)
      await app.reload()
    } catch (err) {
      app.reportError(err, { action: 'setParts' })
    }
  }
  const [tagSaving, setTagSaving] = useState(false)
  const tagSavingRef = useRef(false)
  const tagGroups = useMemo(() => tagGroupsOf(app.tags), [app.tags])

  const createTag = async (data) => {
    if (tagSavingRef.current) return false
    tagSavingRef.current = true
    setTagSaving(true)
    try {
      const created = await app.db.tags.create(data)
      const id = created?.id || data.id
      app.toast(`标签「${created?.label || data.label}」已创建`, 'success')
      app.bump() // 让 TagSelector 读到新标签；已选中的 id 先留在本地
      setExpectedTags((list) => (list.includes(id) ? list : [...list, id]))
      setTagDialogOpen(false)
      return true
    } catch (err) {
      app.reportError(err)
      return false
    } finally {
      tagSavingRef.current = false
      setTagSaving(false)
    }
  }

  // 配图：数据库模式下走云端（和 AI 的 saa image-upload 同一个桶、同一列），
  // 本地模式才落 localStorage。新建时还没有 id，先用 draft: 暂存键占位。
  const cloudImages = Boolean(app.db?.images?.supported)
  const [isNew] = useState(() => !initial?.id)
  const [imageKey] = useState(() => initial?.id || `draft:${Math.random().toString(36).slice(2)}`)
  const localUrl = loadTechniqueImages()[imageKey] || ''
  const cloudUrl = initial?.image_url || ''
  const [image, setImage] = useState(() => cloudUrl || localUrl)
  const [pending, setPending] = useState(null) // { blob, contentType }：选好但还没上传的新图
  const [touched, setTouched] = useState(false) // 用户动过配图（换图 / 移除）
  const [imageBusy, setImageBusy] = useState(false)
  const [imageError, setImageError] = useState('')
  const imageInputRef = useRef(null)

  const pickImage = async (file) => {
    if (!file) return
    setImageBusy(true)
    setImageError('')
    try {
      const { blob, dataUrl, contentType } = await compressImageBlob(file)
      setPending({ blob, contentType })
      setImage(dataUrl) // 先用本地预览，上传完再换成云端 URL
      setTouched(true)
    } catch (err) {
      setImageError(err?.message || '这张图片读不出来，换一张试试。')
    } finally {
      setImageBusy(false)
    }
  }

  const clearImage = () => {
    setPending(null)
    setImage('')
    setTouched(true)
    setImageError('')
    // 本机那份一起清掉：不然云端图删掉后又会回落到这张旧图
    saveTechniqueImage(imageKey, '')
  }

  const canSubmit = !!name.trim() && !imageBusy
  const submit = async () => {
    if (!canSubmit) return
    setImageBusy(true)
    setImageError('')
    try {
      const payload = {
        // 标题是单行语义：多行输入框里的换行在入库前压成空格，列表/榜单不会被撑断
        name: name.trim().replace(/\s*\n+\s*/g, ' '),
        detail: detail.trim() || null,
        problem: problem.trim() || null,
        source: source.trim() || null,
        note: note.trim() || null,
        expectedTags,
      }

      if (cloudImages) {
        if (pending) {
          if (initial?.id) {
            // 已有 id：直接传到 techniques/<id>/cover.<ext>，随这次更新一起写进 image_url
            payload.imageUrl = await app.db.images.uploadTechniqueImage(
              initial.id,
              pending.blob,
              pending.contentType,
              cloudUrl,
            )
          } else {
            // 新建还没有 id：把图带上去，创建成功后由列表页补传
            payload.imageUpload = { blob: pending.blob, contentType: pending.contentType }
          }
        } else if (touched && !image) {
          payload.imageUrl = null // 移除配图：清掉这一列（桶内对象另行删除）
        } else if (initial?.id && !cloudUrl && localUrl) {
          // 这张图还只在本机：顺手补传上云，换设备也还在
          const blob = await dataUrlToBlob(localUrl)
          payload.imageUrl = await app.db.images.uploadTechniqueImage(
            initial.id,
            blob,
            blob.type || 'image/webp',
            cloudUrl,
          )
        } else if (isNew && localUrl) {
          // 新建且没法立刻上传：先在本机挂着，创建成功后搬到新 id 下
          payload.imageDraftKey = imageKey
        }
      } else {
        // 本地模式没有服务器：图只能留在这台设备上
        const next = saveTechniqueImage(imageKey, image)
        if (image && next[imageKey] !== image) {
          setImageError('配图没存上：浏览器存储空间不足，换张小一点的图片或先移除配图再保存。')
          return
        }
        // 新建技巧才有暂存键：列表页创建成功后把它搬到新 id 下
        payload.imageDraftKey = isNew && image ? imageKey : undefined
      }

      const saved = await onSubmit(payload)
      if (cloudImages && saved) {
        // 云端已是唯一真身，本机副本清掉（写库失败就留着，继续当显示兜底）
        saveTechniqueImage(imageKey, '')
        if (touched && !image && cloudUrl) await app.db.images.removeImageByUrl(cloudUrl)
      }
    } catch (err) {
      setImageError(err?.message || '配图没存上')
    } finally {
      setImageBusy(false)
    }
  }

  useEffect(() => {
    onCanSubmitChange?.(canSubmit)
  }, [canSubmit, onCanSubmitChange])

  useImperativeHandle(
    ref,
    () => ({ submit }),
    [
      name,
      detail,
      problem,
      source,
      note,
      expectedTags,
      image,
      pending,
      touched,
      imageKey,
      isNew,
      cloudImages,
      canSubmit,
    ],
  )

  return (
    <div className="m3-form">
      {/* 标题经常 20 字以上（带括号补充说明的长名字很常见），单行输入框看不全，
          改用随内容长高的文本域：1 行起、6 行封顶，超出内部滚动 */}
      <AutoGrowTextArea
        label="技巧名称"
        value={name}
        autoFocus
        maxRows={6}
        onValueChange={setName}
        placeholder="例如：久坐后靠墙站 2 分钟"
      />

      <div className="tech-image">
        <div className="tech-image__head">
          <span className="md-typescale-body-medium">技巧配图</span>
          <span className="md-typescale-body-small text-faint">可不填</span>
        </div>

        {image && (
          <div className="tech-image__preview">
            <img src={image} alt="技巧配图预览" />
          </div>
        )}

        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            pickImage(e.target.files?.[0])
            e.target.value = ''
          }}
        />

        <div className="row-wrap" style={{ gap: 8 }}>
          <Button
            variant="tonal"
            icon="add_photo_alternate"
            disabled={imageBusy}
            onClick={() => imageInputRef.current?.click()}
          >
            {imageBusy ? '处理中…' : image ? '更换图片' : '选择图片'}
          </Button>
          {image && (
            <Button
              variant="text"
              onClick={() => {
                clearImage()
              }}
            >
              移除
            </Button>
          )}
        </div>

        {imageError && (
          <p className="md-typescale-body-small" style={{ margin: 0, color: 'var(--md-sys-color-error)' }}>
            {imageError}
          </p>
        )}

        <p className="md-typescale-body-small text-faint" style={{ margin: 0 }}>
          {cloudImages
            ? `会压缩到 ${IMAGE_MAX_WIDTH}px 宽后存到云端，和 AI（saa image-upload）写的是同一个位置，换设备也还在。`
            : `本地图片会压缩到 ${IMAGE_MAX_WIDTH}px 宽后存在这台设备上，不会上传到服务器。`}
        </p>
      </div>

      <TextArea
        label="可执行要点（可不填）"
        value={detail}
        onValueChange={setDetail}
        rows={3}
        placeholder="例如：引拍至左腰下方，触球瞬间前臂加速，板头亮出，摩擦球中下部"
      />
      <TextArea
        label="解决什么问题（可不填）"
        value={problem}
        onValueChange={setProblem}
        rows={2}
        placeholder="例如：中间位被顶时能快速用爆发力让出位置"
      />
      <TextField
        label="来源（可不填）"
        value={source}
        onValueChange={setSource}
        placeholder="例如：B站 王健教练 / 张继科直播 / 自己悟的"
      />
      <TextField
        label="备注（可不填）"
        value={note}
        onValueChange={setNote}
        placeholder="对练观察、修正记录等与要点本身无关的信息放这里"
      />
      <div>
        <div className="md-typescale-body-small text-faint" style={{ marginBottom: 6 }}>
          预计适用场景（可不填）
        </div>
        <p className="card-hint" style={{ margin: '4px 0 12px' }}>
          只是「觉得这条适合什么情况」，跟记录时真正选的场景无关，不参与统计。
        </p>
        <TagSelector
          tags={app.tags}
          value={expectedTags}
          onChange={setExpectedTags}
          multiple
          compact
          scrollable
          onCreate={() => setTagDialogOpen(true)}
          ariaLabel="选择预计适用标签"
          emptyText="还没有标签。点下面「新建标签」加一个。"
        />
      </div>
      {initial?.id && (
        <div>
          <div className="md-typescale-body-small text-faint" style={{ marginBottom: 6 }}>
            组合成分（可不填）
          </div>
          <p className="card-hint" style={{ margin: '4px 0 12px' }}>
            把这技巧当成几条子技巧的组合。选完立刻生效，技巧列表里会显示成分条数。
          </p>
          <div className="btn-row">
            <Button variant="outlined" icon="edit" onClick={() => setPartsOpen(true)}>
              {partIds.length ? `编辑组合（${partIds.length} 条）` : '编辑组合'}
            </Button>
          </div>
        </div>
      )}
      {partsOpen && initial?.id && (
        <ComposeEditorModal
          technique={initial}
          selected={partIds}
          onClose={() => setPartsOpen(false)}
          onSave={saveParts}
        />
      )}
      {!hideActions && (
        <div className="btn-row">
          <Button variant="filled" disabled={!canSubmit} onClick={submit}>
            {submitLabel}
          </Button>
          <Button variant="text" onClick={onCancel}>
            取消
          </Button>
        </div>
      )}
      {tagDialogOpen && (
        <TagFormDialog
          headline="新建标签"
          onClose={() => setTagDialogOpen(false)}
          existingIds={app.tags.map((t) => t.id)}
          existingLabels={app.tags.map((t) => t.label)}
          groups={tagGroups}
          submitting={tagSaving}
          onSubmit={createTag}
        />
      )}
    </div>
  )
})
