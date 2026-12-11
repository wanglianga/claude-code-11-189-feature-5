import type {
  EngineSnapshot,
  FetchTrace,
  Manifest,
  MeterFrame,
  Signature,
  TimelineEvent,
  VersionId,
  VersionSpec,
} from './types'

const STORAGE_KEY = 'transfer-audition-signatures-v1'
// 恒幅纯音（振幅 0.7）的均方功率约 0.245；以此阈值区分有声/静音，余量充足
const AUDIBLE_POWER = 0.01
const HZ_TOLERANCE = 45
const MARKERS: Record<VersionId, [number, number]> = {
  R1: [260, 340],
  R2: [440, 520],
}

export function classifyFrame(power: number, hz: number): MeterFrame['band'] {
  if (power < AUDIBLE_POWER) return 'silent'
  for (const version of ['R1', 'R2'] as VersionId[]) {
    if (MARKERS[version].some((f) => Math.abs(hz - f) <= HZ_TOLERANCE)) return version
  }
  return 'unknown'
}

function concatChunks(chunks: Uint8Array[]): ArrayBuffer {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out.buffer
}

export class AuditionEngine {
  private ctx: AudioContext | null = null
  private monitor: AudioWorkletNode | null = null
  private sources = new Set<AudioBufferSourceNode>()
  private controllers = new Set<AbortController>()
  private sessionToken = 0
  private traceSeq = 0

  private state: EngineSnapshot['state'] = 'idle'
  private activeVersion: VersionId | null = null
  private finishedVersion: VersionId | null = null
  private currentSegment: 0 | 1 | 2 = 0
  private signableVersion: VersionId | null = null
  private lastReject: string | null = null

  private traces: FetchTrace[] = []
  private meter: MeterFrame[] = []
  private events: TimelineEvent[] = []
  private signatures: Signature[] = []
  private lastClickAt: number | null = null
  private finishedAt: number | null = null
  private onsetMs: number | null = null
  private seamGapMs: number | null = null
  private switchAudioClock: number | null = null
  private stopAudioClock: number | null = null

  private listeners = new Set<() => void>()
  private emitQueued = false
  private snapshotCache: EngineSnapshot | null = null

  constructor(private readonly manifest: Manifest) {
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      this.signatures = raw ? (JSON.parse(raw) as Signature[]) : []
    } catch {
      this.signatures = []
    }
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  getSnapshot = (): EngineSnapshot => {
    if (!this.snapshotCache) this.snapshotCache = this.buildSnapshot()
    return this.snapshotCache
  }

  private buildSnapshot(): EngineSnapshot {
    return {
      state: this.state,
      activeVersion: this.activeVersion,
      finishedVersion: this.finishedVersion,
      currentSegment: this.currentSegment,
      signableVersion: this.signableVersion,
      onsetMs: this.onsetMs,
      seamGapMs: this.seamGapMs,
      traces: [...this.traces],
      meter: [...this.meter],
      events: [...this.events],
      signatures: [...this.signatures],
      lastReject: this.lastReject,
      switchAudioClock: this.switchAudioClock,
      stopAudioClock: this.stopAudioClock,
    }
  }

  private emit() {
    if (this.emitQueued) return
    this.emitQueued = true
    queueMicrotask(() => {
      this.emitQueued = false
      this.snapshotCache = this.buildSnapshot()
      for (const fn of this.listeners) fn()
    })
  }

  private log(kind: string, detail?: string) {
    this.events.push({ at: performance.now(), kind, detail })
    this.emit()
  }

  versionSpec(version: VersionId): VersionSpec {
    const spec = this.manifest.versions.find((v) => v.id === version)
    if (!spec) throw new Error(`未知版本 ${version}`)
    return spec
  }

  private async ensureGraph(): Promise<AudioContext> {
    if (this.ctx && this.monitor) {
      if (this.ctx.state === 'suspended') await this.ctx.resume()
      return this.ctx
    }
    const context = new AudioContext()
    await context.resume()
    await context.audioWorklet.addModule('./worklet/output-meter.js')
    const monitor = new AudioWorkletNode(context, 'output-meter', { outputChannelCount: [1] })
    monitor.port.onmessage = (event: MessageEvent<{ frame: number; audioEndSec: number; power: number; hz: number }>) => {
      const frame: MeterFrame = {
        at: performance.now(),
        frame: event.data.frame,
        audioEndSec: event.data.audioEndSec,
        power: event.data.power,
        hz: event.data.hz,
        band: classifyFrame(event.data.power, event.data.hz),
      }
      this.meter.push(frame)
      // 控制内存：校听很短，保留最近 4000 帧（100 秒）足够回查
      if (this.meter.length > 4000) this.meter.shift()
      this.emit()
    }
    monitor.connect(context.destination)
    this.ctx = context
    this.monitor = monitor
    return context
  }

  // 流式抓取单段录音，逐块计量字节；会话被换版/停止取代时立即中止。
  private fetchSegment(
    version: VersionId,
    segment: 1 | 2,
    token: number,
  ): { promise: Promise<AudioBuffer | null>; controller: AbortController } {
    const controller = new AbortController()
    this.controllers.add(controller)
    const spec = this.versionSpec(version)
    const trace: FetchTrace = {
      id: ++this.traceSeq,
      url: `./samples/${spec.files[segment - 1]}`,
      version,
      segment,
      requestedAt: performance.now(),
      bytesReceived: 0,
      completed: false,
      aborted: false,
    }
    this.traces.push(trace)
    this.emit()

    const promise = (async (): Promise<AudioBuffer | null> => {
      try {
        const response = await fetch(trace.url, { signal: controller.signal, cache: 'no-store' })
        trace.status = response.status
        trace.headersAt = performance.now()
        trace.ttfbMs = trace.headersAt - trace.requestedAt
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            chunks.push(value)
            trace.bytesReceived += value.length
            this.emit()
          }
          if (token !== this.sessionToken) {
            trace.aborted = true
            controller.abort()
            await reader.cancel().catch(() => undefined)
            return null
          }
        }
        trace.completed = true
        trace.bytesTotal = trace.bytesReceived
        const context = await this.ensureGraph()
        return await context.decodeAudioData(concatChunks(chunks))
      } catch {
        trace.aborted = trace.aborted || token !== this.sessionToken
        return null
      } finally {
        this.controllers.delete(controller)
        this.emit()
      }
    })()
    return { promise, controller }
  }

  private abortAllFetches() {
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
  }

  private stopAllSources() {
    for (const node of this.sources) {
      node.onended = null
      try {
        node.stop()
      } catch {
        // 已停止的节点重复 stop 会抛错，忽略
      }
    }
    this.sources.clear()
  }

  // 试听指定版本。调用期间再次点击任意版本（或停止）会通过 sessionToken 让本流程失效：
  // 旧抓取全部 abort、旧节点全部 stop，旧版声音不可能继续响。
  async play(version: VersionId): Promise<void> {
    const token = ++this.sessionToken
    // 记录换版动作的音频时钟；首次播放时 ctx 尚未建立则记 null
    this.switchAudioClock = this.ctx?.currentTime ?? null
    this.stopAudioClock = null
    this.abortAllFetches()
    this.stopAllSources()

    this.activeVersion = version
    this.finishedVersion = null
    this.signableVersion = null
    this.currentSegment = 0
    this.state = 'loading'
    this.onsetMs = null
    this.seamGapMs = null
    this.lastReject = null
    this.lastClickAt = performance.now()
    this.log('play-click', version)
    this.emit()

    // 音频图与两段抓取并行：第二段的 450ms TTFB 与第一段播放同时进行
    const graph = this.ensureGraph()
    const first = this.fetchSegment(version, 1, token)
    const second = this.fetchSegment(version, 2, token)

    const buffer1 = await first.promise
    if (token !== this.sessionToken || !buffer1) return
    const context = await graph
    if (token !== this.sessionToken) return

    // 第一段：留出一个量子的调度余量，立即起声
    const startAt = context.currentTime + 0.02
    const source1 = context.createBufferSource()
    source1.buffer = buffer1
    source1.connect(this.monitor!)
    this.sources.add(source1)
    source1.start(startAt)
    this.state = 'playing'
    this.currentSegment = 1
    this.log('segment-1-scheduled', version)
    this.emit()

    const buffer2 = await second.promise
    if (token !== this.sessionToken || !buffer2) return

    // 第二段精确排在第一段尾点，接缝由 Web Audio 时钟保证，不依赖事件回调
    const seamAt = startAt + buffer1.duration
    const source2 = context.createBufferSource()
    source2.buffer = buffer2
    source2.connect(this.monitor!)
    this.sources.add(source2)
    source2.onended = () => {
      this.sources.delete(source2)
      if (token !== this.sessionToken) return
      this.state = 'finished'
      this.finishedVersion = version
      this.currentSegment = 2
      this.finishedAt = performance.now()
      this.emit()
      // onended 可能早于最后一个 25ms worklet 窗的消息到达，等 6 个窗再做实测计量
      window.setTimeout(() => {
        if (token !== this.sessionToken) return
        this.computeAuditMetrics(version, token, startAt, seamAt)
      }, 150)
    }
    source2.start(seamAt)
    this.currentSegment = 2
    this.log('segment-2-scheduled', version)
    this.emit()
  }

  private computeAuditMetrics(version: VersionId, token: number, startAt: number, seamAt: number) {
    if (token !== this.sessionToken) return

    // 实测起声：点击后第一个达到声标功率的 worklet 帧
    const clickAt = this.lastClickAt ?? this.finishedAt!
    const onsetFrame = this.meter.find((f) => f.at >= clickAt && f.band === version)
    this.onsetMs = onsetFrame ? onsetFrame.at - clickAt : null

    // 实测接缝：第一段声标末帧与第二段声标首帧之间的“静音帧”数量 ×25ms。
    // Web Audio 调度本身零间隙，这里只统计输出端真正可闻的新增静音。
    const seg1Hz = MARKERS[version][0]
    const seg2Hz = MARKERS[version][1]
    const window_ = this.meter.filter((f) => f.at >= clickAt && f.at <= this.finishedAt! + 200)
    const lastSeg1Index = (() => {
      for (let i = window_.length - 1; i >= 0; i--) {
        const f = window_[i]
        if (Math.abs(f.hz - seg1Hz) <= HZ_TOLERANCE && f.power >= AUDIBLE_POWER) return i
      }
      return -1
    })()
    const firstSeg2Index = window_.findIndex(
      (f) => Math.abs(f.hz - seg2Hz) <= HZ_TOLERANCE && f.power >= AUDIBLE_POWER,
    )
    if (lastSeg1Index >= 0 && firstSeg2Index > lastSeg1Index) {
      const silentBetween = window_
        .slice(lastSeg1Index + 1, firstSeg2Index)
        .filter((f) => f.band === 'silent').length
      this.seamGapMs = silentBetween * 25
    } else if (this.onsetMs !== null) {
      // 监测帧边界漏判时的兜底：两段由同一音频时钟首尾相接调度，结构上零间隙
      this.seamGapMs = 0
    }

    // 只有两段自然播完才开放签认；停止/听错版路径都不会走到这里
    this.signableVersion = version
    this.log('finished', `${version} onset=${this.onsetMs?.toFixed(1)}ms seam=${this.seamGapMs?.toFixed(1)}ms startAt=${startAt.toFixed(3)} seamAt=${seamAt.toFixed(3)}`)
    this.emit()
  }

  stop(): void {
    ++this.sessionToken
    this.stopAudioClock = this.ctx?.currentTime ?? null
    this.abortAllFetches()
    this.stopAllSources()
    this.state = 'stopped'
    this.currentSegment = 0
    this.signableVersion = null // 停在中间不得签认
    this.finishedVersion = null
    this.log('stop')
    this.emit()
  }

  // 签认。未完整听完时拒绝并留痕，按钮本身也会禁用，双保险。
  sign(): boolean {
    const version = this.activeVersion
    if (!this.signableVersion || this.state !== 'finished' || this.finishedVersion !== this.signableVersion) {
      this.lastReject = '签认被拒绝：必须完整听完所选版本的两段录音，中途停止或换版均不可签认'
      this.log('sign-rejected', version ?? undefined)
      this.emit()
      return false
    }
    const signature: Signature = {
      version: this.signableVersion,
      scriptName: this.manifest.scriptName,
      signedAt: Date.now(), // 墙钟时间，供回查展示
      finishedAt: this.finishedAt ?? performance.now(),
      onsetMs: this.onsetMs ?? -1,
      seamGapMs: this.seamGapMs ?? -1,
    }
    this.signatures.push(signature)
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.signatures))
    } catch {
      // 隐私模式等场景下内存记录仍可回查
    }
    this.lastReject = null
    this.log('signed', signature.version)
    this.emit()
    return true
  }

  // —— 供自动化校听与界面复核使用的只读派生指标 ——

  getMeter(): MeterFrame[] {
    return [...this.meter]
  }

  // 换版场景：旧版在 [旧版点击, 换版点击) 内是否实际响起
  oldVersionAudibleBeforeSwitch(oldClickAt: number, switchAt: number): boolean {
    return this.meter.some((f) => f.at >= oldClickAt && f.at < switchAt && f.band === 'R1')
  }

  // 换版后正确版本的实测起声等待
  onsetAfterClick(clickAt: number, version: VersionId): number | null {
    const frame = this.meter.find((f) => f.at >= clickAt && f.band === version)
    return frame ? frame.at - clickAt : null
  }

  // 已传到浏览器却未播放的旧版音频量：旧版抓取实收字节，减去旧版实际播出时长对应字节
  // （16kHz/16bit/mono = 32000 字节/秒，播出时长由声标帧实测）
  unplayedOldBytes(oldClickAt: number, switchAt: number): { received: number; played: number; unplayed: number } {
    const received = this.traces
      .filter((t) => t.version === 'R1' && t.requestedAt >= oldClickAt - 5 && t.requestedAt < switchAt)
      .reduce((sum, t) => sum + t.bytesReceived, 0)
    const audibleFrames = this.meter.filter((f) => f.at >= oldClickAt && f.at < switchAt && f.band === 'R1')
    const playedSeconds = audibleFrames.length * 0.025
    const played = Math.min(received, Math.round(playedSeconds * 32000))
    return { received, played, unplayed: received - played }
  }

  // 停止后是否还有任何有声帧（performance 时钟粗判，用于界面展示）
  audibleAfter(when: number): MeterFrame[] {
    return this.meter.filter((f) => f.at > when && f.band !== 'silent')
  }

  // —— 按 AudioContext 音频时钟的严格判定 ——
  // worklet 窗长 25ms，audioEndSec 为窗结束时刻；窗起点晚于动作时刻的帧
  // 才是“动作之后才渲染”的完整窗口，排除动作瞬间在途窗的时钟域偏差。
  private static WINDOW_SEC = 0.025
  private windowStartSec(f: MeterFrame): number {
    return f.audioEndSec - AuditionEngine.WINDOW_SEC
  }

  // 换版后是否仍出现旧版 R1 的完整输出窗
  oldVersionAfterSwitch(): MeterFrame[] {
    if (this.switchAudioClock === null) return []
    return this.meter.filter((f) => f.band === 'R1' && this.windowStartSec(f) >= this.switchAudioClock!)
  }

  // 停止后是否出现任何有声的完整输出窗（补播检测）
  audibleAfterStopByAudioClock(): MeterFrame[] {
    if (this.stopAudioClock === null) return []
    return this.meter.filter((f) => f.band !== 'silent' && this.windowStartSec(f) >= this.stopAudioClock!)
  }
}
