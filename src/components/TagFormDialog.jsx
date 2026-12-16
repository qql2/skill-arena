/**
 * 标签创建 / 编辑表单与 MD3 对话框。
 * ---------------------------------------------------------------------------
 * 从场景管理页抽出，技巧表单里的「新建标签」入口复用同一套校验与布局，
 * 避免两处表单的默认值、别名、分组行为各自漂移。
 */

import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { Button, Dialog, Select, TextField } from '../ui/index.jsx'

/** 中文标签也能用：英文标识留空时自动生成一个稳定 id */
export function makeTagId(label, existing) {
  let base = String(label || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (!base) base = 'tag'
  let id = base
  let n = 2
  while (existing.includes(id)) {
    id = `${base}_${n}`
    n += 1
  }
  return id
}

const TagForm = forwardRef(function TagForm(
  {
    tag,
    existingIds,
    existingLabels,
    groups,
    onSubmit,
    onCancel,
    hideActions = false,
    submitting = false,
    onCanSubmitChange,
  },
  ref,
) {
  const [label, setLabel] = useState(tag?.label || '')
  const [id, setId] = useState(tag?.id || '')
  const [grp, setGrp] = useState(tag?.grp || '其他')
  const [grpNew, setGrpNew] = useState(false) // true = 手输新分组；false = 从现有分组下拉选
  // 别名：搜索用同义词（顿号/逗号/空格分隔都认），不参与场景键
  const [aliasesText, setAliasesText] = useState((tag?.aliases || []).join('、'))
  const isNew = !tag

  const finalId = isNew ? (id.trim() || makeTagId(label, existingIds)) : tag.id
  const duplicate = useMemo(() => {
    const name = label.trim().toLocaleLowerCase()
    return (
      !!name &&
      (existingLabels || []).some((x) => String(x).trim().toLocaleLowerCase() === name)
    )
  }, [label, existingLabels])

  const parsedAliases = () =>
    aliasesText
      .split(/[,，、\s]+/)
      .map((x) => x.trim())
      .filter(Boolean)

  const canSubmit = !!label.trim() && !duplicate && !submitting
  const submit = () => {
    if (!canSubmit) return undefined
    return onSubmit(
      isNew
        ? { id: finalId, label: label.trim(), grp: grp.trim() || '其他', aliases: parsedAliases(), sortOrder: 200 }
        : { label: label.trim(), grp: grp.trim() || '其他', aliases: parsedAliases() },
    )
  }

  useEffect(() => {
    onCanSubmitChange?.(canSubmit)
  }, [canSubmit, onCanSubmitChange])

  useImperativeHandle(ref, () => ({ submit }), [
    label,
    id,
    grp,
    aliasesText,
    isNew,
    finalId,
    duplicate,
    submitting,
  ])

  /** 现有分组里没有当前值时，编辑态自动切到新建模式（保证当前值可见可改） */
  useEffect(() => {
    if (tag && groups.length && !groups.some((g) => g.grp === (tag.grp || '其他'))) setGrpNew(true)
  }, [tag, groups])

  /**
   * 下拉模式下，若 grp 不在选项里（如初始值「其他」而本域无该组），
   * 受控 select 会显示第一个选项但 state 仍是旧值——用户看到选了 A，提交的却是 B。
   */
  useEffect(() => {
    if (grpNew || !groups.length) return
    if (!groups.some((g) => g.grp === grp)) setGrp(groups[0]?.grp || '其他')
  }, [groups, grp, grpNew])

  const switchToNew = () => {
    setGrpNew(true)
    setGrp('')
  }
  const switchToSelect = () => {
    setGrpNew(false)
    setGrp(groups[0]?.grp || '其他')
  }

  return (
    <>
      <TextField
        label="显示名（中文）"
        value={label}
        onValueChange={setLabel}
        placeholder="例如：摆短"
        error={duplicate || undefined}
      />
      {duplicate && (
        <p
          className="md-typescale-body-small"
          style={{ margin: '4px 0 0', color: 'var(--md-sys-color-error)' }}
        >
          已经有同名标签了，换个名字。
        </p>
      )}
      {isNew && (
        <div>
          <TextField
            label="标识（英文小写，可不填）"
            value={id}
            onValueChange={setId}
            placeholder={finalId}
          />
          <p className="card-hint" style={{ marginTop: 4 }}>
            用来组成场景键，建议用有意义的英文。留空会自动用 <code>{finalId}</code>。
          </p>
        </div>
      )}
      <div style={{ marginTop: 4 }}>
        <div className="md-typescale-body-small text-faint" style={{ marginBottom: 6 }}>
          分组
        </div>
        {grpNew || !groups.length ? (
          <div className="btn-row" style={{ gap: 8 }}>
            <TextField
              label="新分组名"
              value={grp}
              onValueChange={setGrp}
              placeholder="输入新分组名，如：部位"
            />
            {groups.length > 0 && (
              <Button variant="text" onClick={switchToSelect} style={{ whiteSpace: 'nowrap' }}>
                选现有
              </Button>
            )}
          </div>
        ) : (
          <div className="btn-row" style={{ gap: 8 }}>
            <Select
              label="分组"
              value={grp}
              onValueChange={setGrp}
              options={groups.map((g) => ({ value: g.grp, label: `${g.grp}（${g.count} 个标签）` }))}
            />
            <Button variant="text" onClick={switchToNew} style={{ whiteSpace: 'nowrap' }}>
              新建分组
            </Button>
          </div>
        )}
      </div>
      <div style={{ marginTop: 4 }}>
        <TextField
          label="别名（搜索用，可留空）"
          value={aliasesText}
          onValueChange={setAliasesText}
          placeholder="起下旋、拉下转"
        />
        <p className="card-hint" style={{ marginTop: 4 }}>
          用顿号或逗号分隔。输这些词也能搜到这个标签（如「起下旋」→ 拉下旋）；别名只影响搜索，不参与场景键。
        </p>
      </div>
      {!hideActions && (
        <div className="btn-row" style={{ marginTop: 8 }}>
          <Button variant="filled" disabled={!canSubmit} onClick={submit}>
            {isNew ? '添加' : '保存'}
          </Button>
          <Button variant="text" onClick={onCancel}>
            取消
          </Button>
        </div>
      )}
    </>
  )
})

/** 标签表单对话框：窄屏 full-screen（主操作在顶栏），宽屏卡片对话框 */
export function TagFormDialog({
  headline,
  tag,
  existingIds,
  existingLabels,
  groups,
  onSubmit,
  onClose,
  submitting = false,
}) {
  const formRef = useRef(null)
  const [canSubmit, setCanSubmit] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    if (!canSubmit || submitting) return
    setError('')
    const ok = await formRef.current?.submit()
    if (ok === false) setError('没保存成功，检查后重试。')
  }

  return (
    <Dialog
      open
      fullscreen
      headline={headline}
      onClose={onClose}
      primaryAction={
        <Button
          variant="text"
          disabled={!canSubmit || submitting}
          loading={submitting}
          onClick={submit}
        >
          {tag ? '保存' : '添加'}
        </Button>
      }
      actions={
        <>
          <Button variant="text" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="filled"
            disabled={!canSubmit || submitting}
            loading={submitting}
            onClick={submit}
          >
            {tag ? '保存' : '添加'}
          </Button>
        </>
      }
    >
      <TagForm
        ref={formRef}
        tag={tag}
        existingIds={existingIds}
        existingLabels={existingLabels}
        groups={groups}
        hideActions
        submitting={submitting}
        onCanSubmitChange={setCanSubmit}
        onCancel={onClose}
        onSubmit={onSubmit}
      />
      {error && (
        <p
          className="md-typescale-body-small"
          style={{ margin: '8px 0 0', color: 'var(--md-sys-color-error)' }}
          role="alert"
        >
          {error}
        </p>
      )}
    </Dialog>
  )
}
