import { useSyncExternalStore, useState } from 'react'
import type { AuditionEngine } from './audio/engine'
import type { HandoverConsole } from './audio/handover'
import type { EngineSnapshot, Manifest } from './audio/types'
import { HandoverPanel } from './HandoverPanel'

const STATE_TEXT: Record<EngineSnapshot['state'], string> = {
  idle: '待校听',
  loading: '取音中',
  playing: '试听中',
  stopped: '已停止',
  finished: '两段已听完',
}

function formatClock(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

export function App({ engine, manifest, handover }: { engine: AuditionEngine; manifest: Manifest; handover: HandoverConsole }) {
  const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot)
  const signable = snap.signableVersion !== null && snap.state === 'finished'
  // 读稿门控：未勾选确认前，两个试听按钮一律禁用
  const [readAck, setReadAck] = useState(false)

  return (
    <main>
      <header>
        <p className="eyebrow">站务 · 交班前校听</p>
        <h1>换乘广播校听台</h1>
        <p className="sub">两版共用稿名：<strong>{manifest.scriptName}</strong>（{manifest.title}）</p>
      </header>

      <section className="card script-card" aria-label="广播原稿">
        <h2>① 先读稿</h2>
        <ol className="script-lines">
          {manifest.segments.map((seg) => (
            <li key={seg.index}>
              <span className="seg-role">第 {seg.index} 段 · {seg.role}</span>
              <span className="seg-text">{seg.text}</span>
            </li>
          ))}
        </ol>
        <p className="marker-note">
          声标（合成纯音，用于核对实际播出）：旧版 R1 = 260 / 340 Hz，现行版 R2 = 440 / 520 Hz；每段录音 {manifest.segmentMs} 毫秒。
        </p>
        <label className="read-confirm">
          <input
            id="read-ack"
            type="checkbox"
            checked={readAck}
            onChange={(e) => setReadAck(e.target.checked)}
          />
          我已读完上述稿件，再开始试听
        </label>
      </section>

      <section className="card" aria-label="校听操作">
        <h2>② 选版 · 完整校听 · 停止 · 签认</h2>
        <div className="tools">
          <button className="play old" data-testid="play-R1" data-version="R1" disabled={!readAck}>试听旧版 R1</button>
          <button className="play current" data-testid="play-R2" data-version="R2" disabled={!readAck}>试听现行版 R2</button>
          <button className="stop" data-testid="stop">停止</button>
          <button className="sign" data-testid="sign" disabled={!signable}>
            {signable ? `签认 ${snap.signableVersion}` : '签认（需完整听完两段）'}
          </button>
        </div>

        <div className="status-grid" data-testid="status-panel">
          <div><span>状态</span><strong data-testid="state">{STATE_TEXT[snap.state]}</strong></div>
          <div><span>当前版本</span><strong data-testid="active-version">{snap.activeVersion ?? '—'}</strong></div>
          <div><span>当前段落</span><strong data-testid="segment">{snap.currentSegment === 0 ? '—' : `第 ${snap.currentSegment} 段`}</strong></div>
          <div><span>可签认版本</span><strong data-testid="signable">{snap.signableVersion ?? '不可签认'}</strong></div>
          <div>
            <span>点击→实际起声</span>
            <strong data-testid="onset">{snap.onsetMs === null ? '—' : `${snap.onsetMs.toFixed(1)} ms`}</strong>
          </div>
          <div>
            <span>两段接缝间隔（实测）</span>
            <strong data-testid="seam">{snap.seamGapMs === null ? '—' : `${snap.seamGapMs.toFixed(1)} ms`}</strong>
          </div>
        </div>
        {snap.lastReject && <p className="reject" role="alert" data-testid="reject">{snap.lastReject}</p>}
      </section>

      <HandoverPanel console={handover} />

      <section className="card" aria-label="实时声学监测">
        <h2>④ 输出实测（AudioWorklet 旁路表，25ms 一帧）</h2>
        <MeterStrip engine={engine} />
      </section>

      <section className="card" aria-label="音频抓取轨迹">
        <h2>⑤ 网络抓取轨迹（字节级计量）</h2>
        <table className="traces" data-testid="traces">
          <thead>
            <tr><th>文件</th><th>版本/段</th><th>TTFB</th><th>已收字节</th><th>完整</th><th>中止</th></tr>
          </thead>
          <tbody>
            {snap.traces.length === 0 && (
              <tr><td colSpan={6} className="muted">尚未点开任何播报——未点开的音频不会整段取得</td></tr>
            )}
            {snap.traces.map((t) => (
              <tr key={t.id} data-testid={`trace-${t.version}-${t.segment}`}>
                <td>{t.url.replace('./samples/', '')}</td>
                <td>{t.version} 第{t.segment}段</td>
                <td>{t.ttfbMs === undefined ? '—' : `${t.ttfbMs.toFixed(0)} ms`}</td>
                <td data-testid={`bytes-${t.version}-${t.segment}`}>{t.bytesReceived}</td>
                <td>{t.completed ? '是' : '否'}</td>
                <td>{t.aborted ? '是' : '否'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card" aria-label="签认回查">
        <h2>⑥ 试听签认记录（本机持久化，可回查）</h2>
        {snap.signatures.length === 0 ? (
          <p className="muted">暂无签认</p>
        ) : (
          <ul className="sign-list" data-testid="signatures">
            {snap.signatures.map((s, i) => (
              <li key={i}>
                <strong>{s.version}</strong>
                <span>稿名：{s.scriptName}</span>
                <span>签认时间：{formatClock(s.signedAt)}</span>
                <span>起声 {s.onsetMs.toFixed(1)} ms｜接缝 {s.seamGapMs.toFixed(1)} ms</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card" aria-label="事件日志">
        <h2>事件日志</h2>
        <ul className="event-log" data-testid="events">
          {snap.events.map((e, i) => (
            <li key={i}><code>{e.at.toFixed(1)}</code> {e.kind}{e.detail ? ` — ${e.detail}` : ''}</li>
          ))}
        </ul>
      </section>
    </main>
  )
}

function MeterStrip({ engine }: { engine: AuditionEngine }) {
  const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot)
  const recent = snap.meter.slice(-12)
  const latest = snap.meter[snap.meter.length - 1]
  return (
    <div>
      <p className="meter-latest" data-testid="meter-latest">
        {latest
          ? `主频 ${latest.hz.toFixed(0)} Hz｜功率 ${latest.power.toFixed(3)}｜判定 ${latest.band}`
          : '尚无输出帧'}
      </p>
      <div className="meter-bars" data-testid="meter-bars">
        {recent.map((f, i) => (
          <i
            key={i}
            className={`bar band-${f.band}`}
            title={`${f.at.toFixed(0)}ms ${f.hz.toFixed(0)}Hz`}
            style={{ height: `${Math.min(100, Math.sqrt(f.power) * 180)}%` }}
          />
        ))}
      </div>
    </div>
  )
}
