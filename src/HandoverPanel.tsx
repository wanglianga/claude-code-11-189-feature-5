import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { HandoverConsole } from './audio/handover'
import type { BatchRecord, HandoverSnapshot } from './audio/handover-types'

function bytesMiB(n: number): string {
  return `${(n / 1048576).toFixed(2)} MiB`
}

function secondsLabel(s: number): string {
  return `${s}s（${Math.round(s / 60)} 分钟）`
}

// 全局 rAF 帧节拍指示：预算口径取各批次“制作→成品”窗口的帧峰最大值，
// 直接写 DOM，不触发 React 渲染；窗口外的截图/复听卡顿不计入本题预算。
function FrameTick({ console: handover }: { console: HandoverConsole }) {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    let raf = 0
    let lastText = ''
    let lastClass = ''
    const tick = () => {
      raf = requestAnimationFrame(tick)
      const el = ref.current
      if (!el) return
      const recent = handover.frameLastGapMs
      const budgetMax = handover.budgetFrameMaxMs
      const text = budgetMax > 0
        ? `制作窗口帧峰最大 ${budgetMax.toFixed(0)} ms · 最近帧间隔 ${recent.toFixed(0)} ms（验收预算 ≤ 180 ms）`
        : `rAF 最近帧间隔 ${recent.toFixed(0)} ms（制作开始后按批次窗口核对，预算 ≤ 180 ms）`
      const cls = `frame-tick ${budgetMax <= 180 ? 'frame-ok' : 'frame-bad'}`
      if (text !== lastText) {
        el.textContent = text
        lastText = text
      }
      if (cls !== lastClass) {
        el.className = cls
        lastClass = cls
      }
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [handover])
  return <span ref={ref} className="frame-tick" data-testid="frame-tick" />
}

// 输出计量表：rAF 直读 console 计量帧并更新条形/文本；高频计量帧不进 React。
// DOM 写入节流到 ~20Hz，且仅在显示值变化时写 textContent，避免帧内布局/GC 压力。
function LiveMeter({ console: handover }: { console: HandoverConsole }) {
  const textRef = useRef<HTMLParagraphElement>(null)
  const barsRef = useRef<HTMLDivElement>(null)
  const BAR_COUNT = 12
  useEffect(() => {
    let raf = 0
    let lastPaint = 0
    let lastText = ''
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick)
      if (now - lastPaint < 80) return
      lastPaint = now
      const meter = handover.getMeter()
      const latest = meter[meter.length - 1]
      const text = latest
        ? `输出主频 ${latest.hz.toFixed(0)} Hz｜功率 ${latest.power.toFixed(3)}｜判定 ${latest.band}`
        : '尚无输出帧（试听需要一次点击起声）'
      if (textRef.current && text !== lastText) {
        textRef.current.textContent = text
        lastText = text
      }
      const bars = barsRef.current?.children
      if (bars) {
        for (let i = 0; i < BAR_COUNT; i++) {
          const bar = bars[i] as HTMLElement | undefined
          if (!bar) continue
          const idx = meter.length - BAR_COUNT + i
          const f = idx >= 0 ? meter[idx] : undefined
          if (!f) {
            bar.style.height = '4%'
            bar.className = 'bar band-silent'
          } else {
            bar.style.height = `${Math.min(100, Math.sqrt(f.power) * 180)}%`
            bar.className = `bar ${f.band === 'silent' ? 'band-silent' : f.band.startsWith('hz-') ? 'band-ho' : 'band-unknown'}`
          }
        }
      }
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [handover])
  const playback = handover.getPlayback()
  return (
    <div className="playback-meter" data-testid="handover-meter">
      <p className="meter-latest" ref={textRef} data-testid="handover-meter-latest">尚无输出帧</p>
      <div className="meter-bars" ref={barsRef} data-testid="handover-meter-bars">
        {Array.from({ length: BAR_COUNT }, (_, i) => <i key={i} className="bar band-silent" style={{ height: '4%' }} />)}
      </div>
      <p className="playback-state" data-testid="handover-playback-state">
        试听状态：{playback.status}
        {playback.file ? ` · ${playback.file}` : ''}
      </p>
    </div>
  )
}

// 批次进度：rAF 直读原地变异的 progress；DOM 写入节流且文本去重，进度更新零 React 重渲染
function LiveProgress({ batchId, console: handover }: { batchId: string; console: HandoverConsole }) {
  const barRef = useRef<HTMLElement>(null)
  const percentRef = useRef<HTMLSpanElement>(null)
  const detailRef = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    let raf = 0
    let lastPercent = ''
    let lastDetail = ''
    const tick = () => {
      raf = requestAnimationFrame(tick)
      const batch = handover.getBatch(batchId)
      if (!batch) return
      const p = batch.progress
      // 宽度每帧直写（单条 style，开销极小）；文本去重避免无效 DOM 写
      if (barRef.current) barRef.current.style.width = `${p.percent}%`
      const percent = `${p.percent}%`
      if (percentRef.current && percent !== lastPercent) {
        percentRef.current.textContent = percent
        lastPercent = percent
      }
      if (detailRef.current && p.detail !== lastDetail) {
        detailRef.current.textContent = p.detail
        lastDetail = p.detail
      }
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [batchId, handover])
  return (
    <div className="batch-progress-row">
      <div
        className="progress"
        role="progressbar"
        aria-valuenow={0}
        aria-valuemin={0}
        aria-valuemax={100}
        data-testid={`batch-progress-${batchId}`}
      >
        <i ref={barRef} style={{ width: '0%' }} />
      </div>
      <span className="progress-percent" ref={percentRef} data-testid={`batch-percent-${batchId}`}>0%</span>
      <p className="progress-detail" ref={detailRef} data-testid={`batch-phase-${batchId}`}>准备中…</p>
    </div>
  )
}

// 卡片内复听 Hz 直读
function ReplayHz({ batchId, console: handover }: { batchId: string; console: HandoverConsole }) {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    let raf = 0
    const tick = () => {
      const el = ref.current
      if (!el) return
      const pb = handover.getPlayback()
      const meter = handover.getMeter()
      const latest = meter[meter.length - 1]
      let text = '复听为浏览器内 Blob 播放，断网可用'
      if (pb.kind === 'batch' && pb.batchId === batchId && pb.status === 'playing') {
        text = latest ? `复听输出 ${latest.hz.toFixed(0)} Hz / ${latest.band}` : '复听起声中…'
      } else if (pb.kind === 'batch' && pb.batchId === batchId && pb.status === 'stopped') {
        text = '复听已停止'
      } else if (pb.kind === 'batch' && pb.batchId === batchId && pb.status === 'ended') {
        text = '复听播放完毕'
      }
      if (el.textContent !== text) el.textContent = text
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [batchId, handover])
  return <span className="replay-meter" ref={ref} data-testid={`batch-replay-meter-${batchId}`}>复听为浏览器内 Blob 播放，断网可用</span>
}

function BatchCard({ batch, console: handover, replaying }: { batch: BatchRecord; console: HandoverConsole; replaying: boolean }) {
  const elapsed = batch.readyAtPerf && batch.startedAtPerf ? batch.readyAtPerf - batch.startedAtPerf : null
  const statusText =
    batch.status === 'producing' ? '制作中'
    : batch.status === 'cancelled' ? '已取消 · 无成品'
    : batch.status === 'error' ? '制作失败'
    : '成品就绪'

  return (
    <div className={`batch-card status-${batch.status}`} data-testid={`batch-card-${batch.id}`} data-status={batch.status}>
      <div className="batch-head">
        <strong data-testid={`batch-label-${batch.id}`}>{batch.kindLabel} · 批次 {batch.id}</strong>
        <span className="ver-badge" data-testid={`batch-version-${batch.id}`}>版号 {batch.version}</span>
        <span className={`batch-status-text status-text-${batch.status}`} data-testid={`batch-status-${batch.id}`}>{statusText}</span>
        <span className="batch-timing" data-testid={`batch-timing-${batch.id}`}>
          {elapsed !== null ? `制作等待 ${(elapsed / 1000).toFixed(2)}s` : batch.status === 'producing' ? '制作中…' : '—'}
        </span>
        <span className={`frame-badge ${batch.frameMaxGapMs !== null && batch.frameMaxGapMs <= 180 ? 'frame-ok' : 'frame-bad'}`} data-testid={`batch-frame-${batch.id}`}>
          制作窗帧峰 {batch.frameMaxGapMs === null ? '—' : `${batch.frameMaxGapMs.toFixed(0)}ms`}/180
        </span>
      </div>

      <p className="batch-snapshot" data-testid={`batch-snapshot-${batch.id}`}>
        按下制作时锁定的内容与顺序：
        {batch.items.map((it) => (
          <span key={it.order} className="snap-item" data-testid={`batch-item-${batch.id}-${it.order}`}>
            第{it.order}段 {it.file}（{it.version}·{it.markerHz}Hz）
          </span>
        ))}
      </p>

      {batch.status === 'producing' && (
        <>
          <LiveProgress batchId={batch.id} console={handover} />
          <div className="batch-cancel-row">
            <button type="button" className="btn-cancel" data-testid={`batch-cancel-${batch.id}`} onClick={() => handover.cancelBatch(batch.id)}>
              取消本批
            </button>
          </div>
        </>
      )}

      {batch.status === 'cancelled' && (
        <p className="cancel-note" role="alert" data-testid={`batch-cancelled-note-${batch.id}`}>
          本批已取消：未创建任何成品文件，下载与复听均不开放；该批次不会再出现可用成品。
        </p>
      )}

      {batch.status === 'error' && <p className="reject" role="alert">{batch.error}</p>}

      {batch.status === 'done' && batch.artifact && (
        <div className="batch-done-row">
          <a
            className="btn-download"
            data-testid={`batch-download-${batch.id}`}
            href={batch.artifact.blobUrl}
            download={batch.artifact.fileName}
          >
            ⬇ 下载离线 WAV（{bytesMiB(batch.artifact.size)} · {secondsLabel(batch.artifact.durationSec)} · {batch.artifact.segmentCount} 段）
          </a>
          <button
            type="button"
            className="btn-replay"
            data-testid={`batch-replay-${batch.id}`}
            onClick={() => void handover.replayBatch(batch.id)}
          >
            {replaying ? '■ 停止复听' : '▶ 成品复听'}
          </button>
          <ReplayHz batchId={batch.id} console={handover} />
        </div>
      )}
    </div>
  )
}

export function HandoverPanel({ console: handover }: { console: HandoverConsole }) {
  const snap: HandoverSnapshot = useSyncExternalStore(handover.subscribe, handover.getSnapshot)
  const [selected, setSelected] = useState<Set<number>>(() => new Set(snap.roster.map((r) => r.order)))

  const toggleOrder = (order: number) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(order)) next.delete(order)
      else next.add(order)
      return next
    })
  }

  const signedTime = snap.correctionSignedAt ? new Date(snap.correctionSignedAt).toLocaleString('zh-CN', { hour12: false }) : null
  const playingBatchId = snap.playback.kind === 'batch' && snap.playback.status === 'playing' ? snap.playback.batchId : null

  return (
    <section className="card handover-card" aria-label="交班批次制作" data-testid="handover-panel">
      <h2>③ 交班批次制作：已签认广播 → 可离线复听的 WAV</h2>
      <p className="ho-intro">
        样本为正式交班记录八段各一分钟录音（声标 200–480Hz 依次编码段序），另有一条同名未签更正稿（R3 · 760Hz）。
        按下「制作」的瞬间锁定本批录音与顺序；制作期间补签更正稿只影响之后的新批次。取消的批次不产生任何可用成品。
      </p>

      <div className="ho-meta">
        <span>记录：{handover.manifest.recordName}</span>
        <span>总时长 {handover.manifest.totalSeconds}s（{handover.manifest.segmentSeconds}s × 8）</span>
        <span>
          当前名册版号：
          <strong className={`ver-badge ver-${snap.recordVersion}`} data-testid="record-version">{snap.recordVersion}</strong>
        </span>
        <FrameTick console={handover} />
      </div>

      <div className="ho-layout">
        <div className="ho-roster-wrap">
          <table className="ho-roster" data-testid="handover-roster">
            <thead>
              <tr><th>入批</th><th>顺序</th><th>段落 / 稿名</th><th>版号</th><th>时长</th><th>声标</th><th>试听</th></tr>
            </thead>
            <tbody>
              {snap.roster.map((item) => (
                <tr key={item.order} className={item.draft ? 'roster-row-draft' : ''} data-testid={`roster-row-${item.order}`}>
                  <td>
                    <input
                      type="checkbox"
                      data-testid={`roster-check-${item.order}`}
                      checked={selected.has(item.order)}
                      onChange={() => toggleOrder(item.order)}
                      aria-label={`第 ${item.order} 段入批选择`}
                    />
                  </td>
                  <td data-testid={`roster-order-${item.order}`}>第 {item.order} 段</td>
                  <td className="roster-title">{item.title}</td>
                  <td>
                    <span className={`ver-badge ver-${item.version}`} data-testid={`roster-version-${item.order}`}>
                      {item.version}{item.draft ? ' · 新稿' : ''}
                    </span>
                  </td>
                  <td>{item.durationSec}s</td>
                  <td className="hz-cell">{item.markerHz} Hz</td>
                  <td>
                    <button
                      type="button"
                      className="btn-mini"
                      data-testid={`handover-play-${item.order}`}
                      onClick={() => void handover.playSegment(item.order)}
                    >
                      试听
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="draft-card" data-testid="draft-card">
            <div className="draft-info">
              <strong>同名未签新稿：{handover.manifest.pendingDraft.title}</strong>
              <span className="muted">
                文件 {handover.manifest.pendingDraft.file}｜版号 {handover.manifest.pendingDraft.version}｜声标 {handover.manifest.pendingDraft.markerHz}Hz｜
                更正第 {handover.manifest.pendingDraft.targetOrder} 段；{handover.manifest.pendingDraft.note}
              </span>
              {snap.correctionSigned && <span className="draft-signed" data-testid="draft-signed-at">已于 {signedTime} 补签（仅作用于补签后的新批次）</span>}
            </div>
            <div className="draft-actions">
              <button type="button" className="btn-mini" data-testid="draft-play" onClick={() => void handover.playDraft()}>试听新稿</button>
              <button
                type="button"
                className="btn-sign-draft"
                data-testid="draft-sign"
                disabled={snap.correctionSigned}
                onClick={() => handover.signCorrection()}
              >
                {snap.correctionSigned ? '✓ 已补签 R3（只影响下一批）' : '补签此更正稿（R3）'}
              </button>
              {snap.correctionSigned && (
                <button type="button" className="btn-mini" data-testid="draft-unsign" onClick={() => handover.unsignCorrection()}>
                  撤销补签 / 复位样本
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="ho-side">
          <div className="ho-actions">
            <button
              type="button"
              className="btn-batch-short"
              data-testid="batch-short"
              onClick={() => {
                setSelected(new Set([1, 2]))
                handover.startQuick('short')
              }}
            >
              制作前两段（短批 · 先交接）
            </button>
            <button
              type="button"
              className="btn-batch-full"
              data-testid="batch-full"
              onClick={() => {
                setSelected(new Set(snap.roster.map((r) => r.order)))
                handover.startQuick('full')
              }}
            >
              制作整班八段
            </button>
            <button
              type="button"
              className="btn-batch-custom"
              data-testid="batch-start-selected"
              disabled={selected.size === 0}
              onClick={() => handover.startSelected([...selected].sort((a, b) => a - b))}
            >
              制作勾选的 {selected.size} 段
            </button>
            <button type="button" className="stop" data-testid="handover-stop" onClick={() => handover.stopPlayback()}>
              停止试听 / 复听
            </button>
            <p className="muted small">
              试听与制作在同一页面、同一窗口并行；制作进度由 rAF 直绘、拼接零重编码，停止按钮始终可点。
            </p>
          </div>
          <LiveMeter console={handover} />
        </div>
      </div>

      <div className="batch-list" data-testid="batch-list">
        <h3 className="batch-list-title">批次记录与成品归属（本页会话）</h3>
        {snap.batches.length === 0 && <p className="muted">尚未制作批次。每个批次独立快照、独立进度、独立成品与下载/复听入口。</p>}
        {snap.batches.map((batch) => (
          <BatchCard key={batch.id} batch={batch} console={handover} replaying={playingBatchId === batch.id} />
        ))}
      </div>

      <ul className="event-log ho-events" data-testid="handover-events">
        {snap.events.slice(-30).map((e, i) => (
          <li key={`${e.at}-${i}`}><code>{e.at.toFixed(1)}</code> {e.kind}{e.detail ? ` — ${e.detail}` : ''}</li>
        ))}
      </ul>
    </section>
  )
}
