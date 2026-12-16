/**
 * 记忆卡（Anki 接入）
 * ---------------------------------------------------------------------------
 * 顶部看「会有多少张卡 / 上次导出 / 这次变了几个场景」，
 * 中间是可以翻面的卡片预览（与 Anki 里看到的一致），
 * 下面是全部有默认值的配置，最底下是导入操作条。
 * 检测到本机 AnkiConnect 时多一个「直接写入 Anki」，否则静默只给文件。
 */

import { useEffect, useMemo, useState } from 'react'
import { useApp, useAsync } from '../lib/store.jsx'
import { Button, Card, Checkbox, Empty, Loading, Select, TextField } from '../ui/index.jsx'
import { friendlyDate, classNames } from '../lib/format.js'
import {
  KING_CHANGE_OPTIONS,
  KIND_LABELS,
  MIN_BATTLES_OPTIONS,
  PER_SCENARIO_OPTIONS,
  SCOPE_OPTIONS,
  ankiConnectHelp,
  ankiFileName,
  buildAnkiModel,
  loadConfig,
  loadSnapshot,
  makeDefaultConfig,
  probeAnki,
  saveConfig,
  saveSnapshot,
  serializeAnkiText,
  snapshotOf,
  writeToAnki,
} from '../lib/anki.js'

const PREVIEW_LIMIT = 8

export default function AnkiView() {
  const app = useApp()
  const domainName = app.currentDomain?.name || ''
  const defaults = useMemo(() => makeDefaultConfig(domainName), [domainName])

  const [config, setConfig] = useState(() => loadConfig(app.domainId, domainName))
  const [snapshot, setSnapshot] = useState(() => loadSnapshot(app.domainId))
  const [flipped, setFlipped] = useState(() => new Set())
  const [ankiStatus, setAnkiStatus] = useState('checking')
  const [writing, setWriting] = useState(false)
  const [ankiError, setAnkiError] = useState('')
  const [showConnectHelp, setShowConnectHelp] = useState(false)

  // 切知识库：配置和快照都按域隔离，别把 A 库的卡组名带到 B 库
  useEffect(() => {
    setConfig(loadConfig(app.domainId, domainName))
    setSnapshot(loadSnapshot(app.domainId))
    setFlipped(new Set())
    setAnkiError('')
  }, [app.domainId, domainName])

  // 探活一次：本机没装 / 没开 AnkiConnect 就静默降级
  useEffect(() => {
    let dead = false
    probeAnki().then((ok) => {
      if (!dead) setAnkiStatus(ok ? 'on' : 'off')
    })
    return () => {
      dead = true
    }
  }, [])

  const rows = useAsync(
    () => (app.db ? app.db.leaderboardAll() : []),
    [app.version, app.domainId],
  )

  const model = useMemo(
    () =>
      buildAnkiModel({
        domain: app.currentDomain,
        config,
        scenarioStats: app.scenarioStats,
        leaderboardRows: rows.data || [],
        techniques: app.techniques,
        parts: app.parts,
        techniquesById: app.techniquesById,
        tagsById: app.tagsById,
        snapshot,
      }),
    [
      app.currentDomain,
      config,
      app.scenarioStats,
      rows.data,
      app.techniques,
      app.parts,
      app.techniquesById,
      app.tagsById,
      snapshot,
    ],
  )

  const cfg = model.config
  const text = useMemo(
    () => serializeAnkiText(model.exportCards, { deckName: cfg.deckName }),
    [model.exportCards, cfg.deckName],
  )

  const update = (patch) => {
    setConfig((prev) => {
      const next = { ...prev, ...patch }
      saveConfig(app.domainId, next)
      return next
    })
  }

  const resetConfig = () => {
    setConfig(defaults)
    saveConfig(app.domainId, defaults)
    app.toast('已恢复默认配置')
  }

  const markExported = () => {
    const next = saveSnapshot(app.domainId, snapshotOf(model))
    setSnapshot(next)
    return next
  }

  const download = () => {
    if (!model.exportCards.length) {
      app.toast('当前配置下没有卡片可导出', 'error')
      return
    }
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = ankiFileName(app.domainId)
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    markExported()
    app.toast(`已生成 ${model.exportCards.length} 张卡，去 Anki 里导入吧`)
  }

  const copy = async () => {
    if (!model.exportCards.length) {
      app.toast('当前配置下没有卡片可复制', 'error')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      app.toast('已复制，粘贴进一个 .txt 文件就能导入 Anki')
    } catch {
      app.toast('浏览器不让复制，请改用「下载导入文件」', 'error')
    }
  }

  const writeAnki = async () => {
    if (!model.exportCards.length || writing) return
    setWriting(true)
    setAnkiError('')
    try {
      const result = await writeToAnki({
        cards: model.exportCards,
        deckName: cfg.deckName,
        suspendRetired: cfg.kingChange === 'tagSuspend',
      })
      markExported()
      const bits = [`新增 ${result.added} 张`, `更新 ${result.updated} 张`]
      if (result.suspended) bits.push(`暂停 ${result.suspended} 张旧卡`)
      app.toast(`已写入 Anki：${bits.join('、')}`)
    } catch (err) {
      setAnkiError(`${err?.message || err}\n\n${ankiConnectHelp()}`)
    } finally {
      setWriting(false)
    }
  }

  const toggleFlip = (key) => {
    setFlipped((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const preview = model.cards.slice(0, PREVIEW_LIMIT)
  const rest = model.cards.length - preview.length
  const lastExportText = model.lastExportAt ? friendlyDate(model.lastExportAt) : '从未'

  return (
    <div className="view">
      <Card variant="outlined">
        <h2 className="md-typescale-title-medium" style={{ margin: '0 0 4px' }}>
          把「遇到这种情况先做什么」装进 Anki
        </h2>
        <p className="hint" style={{ marginTop: 0 }}>
          卡片正面永远是情境，背面是冠军、为什么是它、具体怎么做。同一张卡重复导入会更新，不会变成两张。
        </p>

        <div className="anki-summary">
          <div className="anki-stat">
            <div className="anki-stat__value tabular">{model.summary.cardCount}</div>
            <div className="anki-stat__label">张卡</div>
          </div>
          <div className="anki-stat">
            <div className="anki-stat__value tabular">{model.summary.eligibleScenes}</div>
            <div className="anki-stat__label">个场景够格</div>
          </div>
          <div className="anki-stat">
            <div className="anki-stat__value">{lastExportText}</div>
            <div className="anki-stat__label">上次导出</div>
          </div>
        </div>

        <p className="hint" style={{ marginBottom: 0 }}>
          卡组：<strong>{cfg.deckName}</strong> · 本次导出 {model.summary.exportCount} 张
          {cfg.scope === 'changed'
            ? `（${model.summary.changedCards} 张有变化）`
            : model.summary.firstExport
              ? '（第一次导入）'
              : `（其中 ${model.summary.changedCards} 张有变化）`}
        </p>
        {(() => {
          // 每个被挡住的场景都说清原因，免得「明明有技巧却没卡」像是 bug
          const { threshold, noVersus, single } = model.summary.skipped
          const reasons = []
          if (threshold > 0) reasons.push({ n: threshold, text: `对战不到 ${cfg.minBattles} 场` })
          if (noVersus > 0) reasons.push({ n: noVersus, text: '没真比过' })
          if (single > 0) reasons.push({ n: single, text: '只有一条技巧' })
          if (!reasons.length) return null
          const total = reasons.reduce((sum, r) => sum + r.n, 0)
          const detail =
            reasons.length === 1
              ? `${reasons[0].text}，暂不出卡`
              : `没出卡：${reasons.map((r) => `${r.text} ${r.n} 个`).join('，')}`
          return (
            <p className="hint" style={{ marginBottom: 0 }}>
              另有 {total} 个场景{detail}。
            </p>
          )
        })()}
      </Card>

      <Card variant="outlined">
        <div className="row-wrap" style={{ marginBottom: 8 }}>
          <h3 className="md-typescale-title-small" style={{ margin: 0 }}>
            卡片预览
          </h3>
          <span className="hint">点一下卡片看背面</span>
          <div className="spacer" />
          <span className="hint tabular">{model.cards.length} 张</span>
        </div>

        {rows.loading && !rows.data && <Loading label="正在算卡片" />}

        {!rows.loading && model.cards.length === 0 && (
          <Empty title="这个门槛下还没有可记的场景">
            {model.summary.totalScenes === 0 ? (
              <p>这个库还没有对战记录。给技巧填上「适用标签」，单技巧的场景就会出「唯一答案」卡。</p>
            ) : (
              <p>
                换个更低的门槛，或先去打几场。这个知识库现在有 {model.summary.totalScenes} 个场景，
                但都还没打满 {cfg.minBattles} 场。
              </p>
            )}
            <div style={{ marginTop: 12 }}>
              <Button variant="tonal" onClick={() => update({ minBattles: 1 })}>
                降到 1 场
              </Button>
            </div>
          </Empty>
        )}

        <div className="anki-preview">
          {preview.map((card) => {
            const isFlipped = flipped.has(card.key)
            return (
              <button
                key={card.key}
                type="button"
                className={classNames('anki-card', isFlipped && 'is-flipped')}
                aria-pressed={isFlipped}
                onClick={() => toggleFlip(card.key)}
              >
                <span className="anki-card__meta">
                  <span className="m3-badge m3-badge--neutral">
                    {KIND_LABELS[card.kind] || '卡片'}
                    {card.role === 'runnerUp' ? ' · 备选' : ''}
                  </span>
                  <span className="anki-card__scene">{card.sceneLabel}</span>
                  <span className="spacer" />
                  <span className="anki-card__flip">{isFlipped ? '收起' : '翻面'}</span>
                </span>
                <span
                  className="anki-card__body"
                  // 内容由本模块用转义后的文本拼成（见 lib/anki.js 的 esc），不接收外部 HTML
                  dangerouslySetInnerHTML={{ __html: isFlipped ? card.back : card.front }}
                />
                {card.changed && !model.summary.firstExport && !isFlipped && (
                  <span className="anki-card__changed">有变化</span>
                )}
              </button>
            )
          })}
        </div>

        {rest > 0 && (
          <p className="hint" style={{ marginBottom: 0 }}>
            还有 {rest} 张没展开，导出的文件里是全部。
          </p>
        )}
      </Card>

      {ankiError && (
        <div className="anki-connect-error" role="alert">
          <strong className="md-typescale-title-small">没写进 Anki</strong>
          <p className="md-typescale-body-small" style={{ whiteSpace: 'pre-wrap', margin: '6px 0 0' }}>
            {ankiError}
          </p>
        </div>
      )}

      <div className="anki-actionbar">
        <div className="anki-actionbar__buttons">
          <Button variant="filled" icon="download" onClick={download} disabled={!model.exportCards.length}>
            下载导入文件
          </Button>
          <Button variant="outlined" icon="copy" onClick={copy} disabled={!model.exportCards.length}>
            复制
          </Button>
          {ankiStatus === 'on' && (
            <Button
              variant="tonal"
              icon="sync"
              onClick={writeAnki}
              loading={writing}
              disabled={!model.exportCards.length}
            >
              {writing ? '正在写入…' : '直接写入 Anki'}
            </Button>
          )}
          {ankiStatus === 'off' && (
            <Button variant="text" onClick={() => setShowConnectHelp((v) => !v)}>
              {showConnectHelp ? '收起连接说明' : '没有「直接写入」？看原因'}
            </Button>
          )}
        </div>
        <p className="hint" style={{ margin: 0 }}>
          导入时一定选「更新已有笔记」；选「新建」会变成重复卡。
        </p>
        {showConnectHelp && ankiStatus === 'off' && (
          <p className="hint" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
            {ankiConnectHelp()}
          </p>
        )}
      </div>

      <Card variant="outlined">
        <div className="row-wrap" style={{ marginBottom: 8 }}>
          <h3 className="md-typescale-title-small" style={{ margin: 0 }}>
            规则
          </h3>
          <div className="spacer" />
          <Button variant="text" onClick={resetConfig}>
            恢复默认
          </Button>
        </div>

        <div className="anki-config">
          <div className="anki-config__item anki-config__item--wide">
            <TextField
              label="卡组名"
              value={config.deckName}
              onValueChange={(v) => update({ deckName: v })}
            />
            <p className="hint">
              用 <code>::</code> 会在 Anki 里建成父子卡组，例如「技巧竞技场::{domainName || '我的知识库'}」。
            </p>
          </div>

          <div className="anki-config__item">
            <Select
              label="入选门槛"
              value={String(cfg.minBattles)}
              onValueChange={(v) => update({ minBattles: Number(v) })}
              options={MIN_BATTLES_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }))}
            />
            <p className="hint">场景里对战少于这个数就不出卡，避免把一两场的偶然当结论。</p>
          </div>

          <div className="anki-config__item">
            <Select
              label="每场景记几个"
              value={String(cfg.perScenario)}
              onValueChange={(v) => update({ perScenario: Number(v) })}
              options={PER_SCENARIO_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }))}
            />
            <p className="hint">选「冠军 + 备选」会多一张「首选不好用时怎么办」。</p>
          </div>

          <div className="anki-config__item">
            <Select
              label="换王时旧卡怎么处理"
              value={cfg.kingChange}
              onValueChange={(v) => update({ kingChange: v })}
              options={KING_CHANGE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            />
            <p className="hint">
              {KING_CHANGE_OPTIONS.find((o) => o.value === cfg.kingChange)?.hint}。
              {cfg.kingChange === 'tagSuspend' && '文件导入不能自动暂停，需要直连 Anki。'}
            </p>
          </div>

          <div className="anki-config__item">
            <Select
              label="导出范围"
              value={cfg.scope}
              onValueChange={(v) => update({ scope: v })}
              options={SCOPE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            />
            <p className="hint">经常重复导入时选「只导有变化的」，文件更小、导入更快。</p>
          </div>

          <div className="anki-config__item anki-config__item--wide">
            <div className="anki-checks">
              <Checkbox
                checked={config.scenarioCards}
                onCheckedChange={(v) => update({ scenarioCards: v })}
                label="场景卡（场景 → 先做什么）"
              />
              <Checkbox
                checked={config.contrastCards}
                onCheckedChange={(v) => update({ contrastCards: v })}
                label="辨析卡（冠军和亚军怎么选）"
              />
              <Checkbox
                checked={config.techniqueCards}
                onCheckedChange={(v) => update({ techniqueCards: v })}
                label="技巧卡（技巧是什么、什么时候用）"
              />
              <Checkbox
                checked={config.singleTechniqueCards}
                onCheckedChange={(v) => update({ singleTechniqueCards: v })}
                label="只有一条技巧的场景，也当冠军出卡"
              />
              <Checkbox
                checked={config.requireVersus}
                onCheckedChange={(v) => update({ requireVersus: v })}
                label="必须真比过才出卡（至少两条技巧有战绩）"
              />
              <Checkbox
                checked={config.showRecord}
                onCheckedChange={(v) => update({ showRecord: v })}
                label="显示战绩（场次 / 胜率 / 积分）"
              />
              <Checkbox
                checked={config.images}
                onCheckedChange={(v) => update({ images: v })}
                label="卡片背面带技巧配图（Anki 需联网）"
              />
            </div>
            <p className="hint">
              技巧卡只为登顶过的技巧出卡；技巧很多时卡量会明显变多，默认关闭。
              「只有一条技巧」的场景不看门槛，因为它压根没有对手。
            </p>
          </div>
        </div>
      </Card>

      <Card variant="outlined">
        <details className="anki-help">
          <summary>怎么导入？手机不需要电脑，两份说明</summary>
          <p className="hint" style={{ marginTop: 8 }}>
            <strong>手机（AnkiDroid，不用开电脑）</strong>
          </p>
          <ol>
            <li>在本页点「下载导入文件」，文件会进手机的「下载」目录。</li>
            <li>打开 AnkiDroid → 右上角三点 → 导入牌组 → 选「文本文件」→ 找到刚下载的 .txt。</li>
            <li>
              导入时把「更新已有笔记」选上；以后重复导入同一份文件只更新背面，不会多出重复卡。
              导入完 AnkiDroid 会自己同步到 AnkiWeb，电脑上打开就有。
            </li>
          </ol>
          <p className="hint">
            <strong>电脑（桌面 Anki，可选）</strong>
          </p>
          <ol>
            <li>下载同一个 .txt。</li>
            <li>Anki → 文件 → 导入，选中它；卡组按配置名自动建好。</li>
            <li>同样选「更新已有笔记」再点导入。</li>
          </ol>
          <p className="hint">
            「直接写入 Anki」只有电脑端才有：它连的是桌面 Anki 的 AnkiConnect 插件（代码 2055492159）。
            要用就在插件配置的 <code>webCorsOriginList</code> 里加上本页地址，重启 Anki，
            之后回到本页会出现这个按钮。手机端没有这个插件，走上面的导入。
          </p>
        </details>
        <p className="hint" style={{ marginBottom: 0 }}>
          「上一任」只在真的换过王之后出现；换王靠上次导出时的快照对比，存在本机浏览器里，不上传。
        </p>
      </Card>
    </div>
  )
}
