/**
 * 编辑组合成分（技巧详情「编辑成分」、技巧编辑表单「编辑组合」共用）
 * ---------------------------------------------------------------------------
 * 2026-12-18：独立的「快速组合弹窗」（ComposeModal）已删除，组合能力收进技巧编辑。
 * 这里不再自带一套列表 + 搜索 + 排序，直接复用 TechniquePicker 的多选模式，
 * 「按场景找技巧」在全站只保留一套实现（分组 + 搜索 + 积分排序）。
 */
import { TechniquePicker } from './TechniquePicker.jsx'
import { useApp } from '../lib/store.jsx'

export function ComposeEditorModal({ technique, selected, onSave, onClose }) {
  const app = useApp()
  const name = technique?.name || ''
  return (
    <TechniquePicker
      multi
      title={`编辑组合成分 · ${name.slice(0, 14)}${name.length > 14 ? '…' : ''}`}
      techniques={app.techniques}
      // 场景上下文 = 该技巧的预计适用标签；没挂标签时退化成「全部技巧」一组
      inheritTags={technique?.expected_tags || []}
      tagsById={app.tagsById}
      excludeId={technique?.id}
      selectedIds={selected || []}
      confirmLabel="保存成分"
      onConfirm={(ids) => onSave(ids)}
      onClose={onClose}
    />
  )
}
