// 交班批次制作控制台（框架无关的外部 store）。
//
// 核心语义（题面）：
// 1. 按下「制作」的瞬间，把当前已签认名册的录音文件与顺序深拷贝为批次快照，
//    批次后续全程只使用该快照；值班期间补签更正稿只改变当前名册，只影响下一批。
// 2. 取消通过每批独立的取消标志 + AbortController 生效：制作循环在每个
//    抓取分块/段边界检查，取消后绝不创建 Blob/下载成品。
// 3. 制作管线利用样本本身就是 PCM16/mono/16k WAV：逐段抓取后剥掉 44 字节
//    容器头，把各段 data 块作为 Blob 部件与统一新头直接拼接（零重编码、
//    字节级保真）。进度只原地变异、由界面的 rAF 组件直读直绘，不触发
//    React 高频重渲染；抓取分块与段间让出主线程，保证 4 倍 CPU 降速下
//    rAF 相邻画面更新间隔仍 ≤ 180ms。
// 4. 名册试听与成品复听走独立 AudioContext + 同一个 output-meter worklet；
//    高频计量帧只入数组、不进 React store，界面用 rAF 直读；停止令牌化
//    停源，并按 AudioContext 音频时钟严格核对无补播。
import type {
  BatchKind,
  BatchRecord,
  HandoverEvent,
  HandoverManifest,
  HandoverMeterFrame,
  HandoverSnapshot,
  PlaybackState,
  RosterItem,
} from './handover-types'
import { FRAME_BUDGET_MS } from './handover-types'

const SIGN_STORAGE_KEY = 'station-handover-correction-signed-v1'
const AUDIBLE_POWER = 0.01
const HZ_TOLERANCE = 45

const MARKER_FREQS = [200, 240, 280, 320, 360, 400, 440, 480, 760, 260, 340, 440, 520]

function classifyBand(power: number, hz: number): string {
  if (power < AUDIBLE_POWER) return 'silent'
  for (const f of MARKER_FREQS) {
    if (Math.abs(hz - f) <= HZ_TOLERANCE) return `hz-${f}`
  }
  return 'unknown'
}

function yieldToUI(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
    channel.port2.postMessage(null)
  })
}

function ascii(view: DataView, offset: number, length: number): string {
  let out = ''
  for (let i = 0; i < length; i++) out += String.fromCharCode(view.getUint8(offset + i))
  return out
}

interface ParsedWav {
  pcm: Uint8Array
  sampleRate: number
}

// 解析 WAV 容器，定位首个 data 块的 PCM 字节；本工程样本均为标准 PCM16/mono。
function extractPcm16(wav: ArrayBuffer): ParsedWav {
  const view = new DataView(wav)
  if (wav.byteLength < 44 || ascii(view, 0, 4) !== 'RIFF' || ascii(view, 8, 4) !== 'WAVE') {
    throw new Error('非法 WAV：缺少 RIFF/WAVE 头')
  }
  let offset = 12
  let sampleRate = 0
  let dataOffset = -1
  let dataLength = 0
  while (offset + 8 <= wav.byteLength) {
    const id = ascii(view, offset, 4)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (id === 'fmt ') {
      const audioFormat = view.getUint16(body, true)
      const channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      const bitsPerSample = view.getUint16(body + 14, true)
      if (audioFormat !== 1 || channels !== 1 || bitsPerSample !== 16) {
        throw new Error(`仅支持 PCM16/mono，实际 format=${audioFormat} ch=${channels} bits=${bitsPerSample}`)
      }
    } else if (id === 'data') {
      dataOffset = body
      dataLength = size
      break
    }
    offset = body + size + (size & 1) // 块按偶数字节对齐
  }
  if (dataOffset < 0 || sampleRate === 0) throw new Error('WAV 缺少 fmt/data 块')
  const pcm = new Uint8Array(wav, dataOffset, Math.min(dataLength, wav.byteLength - dataOffset))
  return { pcm, sampleRate }
}

// 生成 44 字节标准 PCM WAV 头（DataView 直接写入 ArrayBuffer）。
function buildWavHeader(pcmBytes: number, sampleRate: number): ArrayBuffer {
  const header = new ArrayBuffer(44)
  const view = new DataView(header)
  const writeText = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i))
  }
  writeText(0, 'RIFF')
  view.setUint32(4, 36 + pcmBytes, true)
  writeText(8, 'WAVE')
  writeText(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byte rate
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true)
  writeText(36, 'data')
  view.setUint32(40, pcmBytes, true)
  return header
}

interface AudioGraph {
  context: AudioContext
  monitor: AudioWorkletNode
}

interface FrameSample {
  at: number
  gap: number
}

export class HandoverConsole {
  // 当前名册（补签后第 targetOrder 段替换为新稿）；批次快照在 startBatch 时深拷贝
  private roster: RosterItem[]
  private correctionSigned = false
  private correctionSignedAt: number | null = null

  // 批次记录原地变异进度；仅结构/状态变化时通过 store 通知 React
  private batches: BatchRecord[] = []
  private batchSeq = 0
  private cancelFlags = new Set<string>()
  private controls = new Map<string, AbortController>()

  private events: HandoverEvent[] = []

  // 试听/复听音频图
  private graphPromise: Promise<AudioGraph> | null = null
  private liveContext: AudioContext | null = null
  private sources = new Set<AudioBufferSourceNode>()
  private playbackToken = 0
  /** 正在异步解码/起声的批次复听 id；解码期间再次点击同一按钮视为停止 */
  private replayPendingId: string | null = null
  playback: PlaybackState = {
    kind: null,
    order: null,
    batchId: null,
    file: null,
    status: 'idle',
    startedAtPerf: null,
    stopAudioClock: null,
  }
  private meter: HandoverMeterFrame[] = []
  private bufferCache = new Map<string, AudioBuffer>()

  // rAF 画面更新间隔监测（独立于 React 渲染，反映真实画面节拍）
  private frameSamples: FrameSample[] = []
  private lastFrameAt: number | null = null
  frameLastGapMs = 0
  frameMaxGapMs = 0
  /** 所有已结算批次“制作开始→成品可下载/取消”窗口的帧峰最大值（预算口径） */
  budgetFrameMaxMs = 0

  private listeners = new Set<() => void>()
  private emitQueued = false
  private snapshotCache: HandoverSnapshot | null = null

  constructor(readonly manifest: HandoverManifest) {
    this.roster = manifest.segments.map((s) => ({ ...s }))
    try {
      const raw = localStorage.getItem(SIGN_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as { signed?: boolean; signedAt?: number }
        if (parsed.signed) {
          this.correctionSigned = true
          this.correctionSignedAt = parsed.signedAt ?? null
          this.roster = this.deriveRoster(true)
        }
      }
    } catch {
      // 隐私模式等场景退化为内存态
    }
    this.pushEvent('console-ready', `${manifest.recordName}：${this.roster.length} 段正式记录`)
    requestAnimationFrame(this.frameLoop)
  }

  // —— 外部 store 协议 ——
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  getSnapshot = (): HandoverSnapshot => {
    if (!this.snapshotCache) this.snapshotCache = this.buildSnapshot()
    return this.snapshotCache
  }

  // 快照与内部共享批次/名册引用：进度原地变异后，rAF 直读组件总能看到最新值；
  // 只有 emit（结构/状态变化）才会让 useSyncExternalStore 触发 React 重渲染。
  private buildSnapshot(): HandoverSnapshot {
    return {
      correctionSigned: this.correctionSigned,
      correctionSignedAt: this.correctionSignedAt,
      recordVersion: this.correctionSigned ? 'R3' : this.manifest.formalVersion,
      roster: this.roster,
      batches: this.batches,
      playback: this.playback,
      meter: this.meter,
      events: this.events,
      frameLastGapMs: this.frameLastGapMs,
      frameMaxGapMs: this.frameMaxGapMs,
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

  private pushEvent(kind: string, detail?: string) {
    this.events.push({ at: performance.now(), kind, detail })
    if (this.events.length > 200) this.events.shift()
  }

  getBatch(id: string): BatchRecord | undefined {
    return this.batches.find((b) => b.id === id)
  }

  getMeter(): HandoverMeterFrame[] {
    return this.meter
  }

  getPlayback(): PlaybackState {
    return this.playback
  }

  // —— 补签（换稿）：只改变当前名册，不触碰任何已存在批次快照 ——
  signCorrection(): void {
    if (this.correctionSigned) return
    this.correctionSigned = true
    this.correctionSignedAt = Date.now()
    this.roster = this.deriveRoster(true)
    try {
      localStorage.setItem(
        SIGN_STORAGE_KEY,
        JSON.stringify({ signed: true, signedAt: this.correctionSignedAt, version: this.manifest.pendingDraft.version, targetOrder: this.manifest.pendingDraft.targetOrder }),
      )
    } catch {
      // 持久化失败不影响本页语义
    }
    this.pushEvent('correction-signed', `已补签 ${this.manifest.pendingDraft.version} 更正稿：第 ${this.manifest.pendingDraft.targetOrder} 段（${this.manifest.pendingDraft.file}），仅影响后续新批次`)
    this.emit()
  }

  unsignCorrection(): void {
    this.correctionSigned = false
    this.correctionSignedAt = null
    this.roster = this.deriveRoster(false)
    try {
      localStorage.removeItem(SIGN_STORAGE_KEY)
    } catch {
      // ignore
    }
    this.pushEvent('correction-unsigned', '已撤销补签，当前名册恢复正式 R2 八段')
    this.emit()
  }

  private deriveRoster(signed: boolean): RosterItem[] {
    const base = this.manifest.segments.map((s) => ({ ...s }))
    if (!signed) return base
    const draft = this.manifest.pendingDraft
    base[draft.targetOrder - 1] = {
      order: draft.targetOrder,
      id: draft.id,
      file: draft.file,
      title: draft.title,
      version: draft.version,
      durationSec: draft.durationSec,
      markerHz: draft.markerHz,
      draft: true,
    }
    return base
  }

  // —— 批次制作入口 ——
  startQuick(kind: Extract<BatchKind, 'short' | 'full'>): BatchRecord {
    if (kind === 'short') {
      // 短批=当前名册前两段（题面：同一班样本先制作前两段供先交接）
      return this.startBatch(
        this.roster.slice(0, 2).map((r) => r.order),
        'short',
        '短批·前两段先交接',
      )
    }
    return this.startBatch(
      this.roster.map((r) => r.order),
      'full',
      '整班·八段完整交接',
    )
  }

  startSelected(orders: number[]): BatchRecord {
    const sorted = [...new Set(orders)].sort((a, b) => a - b)
    const kind: BatchKind = sorted.length === 2 && sorted[0] === 1 && sorted[1] === 2 ? 'short' : 'custom'
    const label = kind === 'short' ? '短批·前两段先交接' : `自选·${sorted.length} 段`
    return this.startBatch(sorted, kind, label)
  }

  startBatch(orders: number[], kind: BatchKind, kindLabel: string): BatchRecord {
    const orderSet = new Set(orders)
    // 关键：在点击当刻深拷贝冻结快照（文件、顺序、版号、声标全部固化）
    const items: RosterItem[] = this.roster
      .filter((r) => orderSet.has(r.order))
      .sort((a, b) => a.order - b.order)
      .map((r) => ({ ...r }))
    if (items.length === 0) throw new Error('批次内容为空')

    const seq = ++this.batchSeq
    const batch: BatchRecord = {
      id: `B${String(seq).padStart(2, '0')}`,
      seq,
      kind,
      kindLabel,
      version: this.correctionSigned ? 'R3' : this.manifest.formalVersion,
      createdAt: Date.now(),
      startedAtPerf: performance.now(),
      readyAtPerf: null,
      items,
      status: 'producing',
      progress: {
        phase: 'fetch',
        percent: 0,
        doneSegments: 0,
        totalSegments: items.length,
        receivedBytes: 0,
        totalPcmBytes: items.reduce((sum, i) => sum + Math.round(i.durationSec * this.manifest.sampleRate * 2), 0),
        detail: `锁定 ${items.length} 段快照，开始抓取`,
      },
      artifact: null,
      frameMaxGapMs: null,
    }
    this.batches.push(batch)
    this.cancelFlags.delete(batch.id)
    this.pushEvent('batch-start', `${batch.id} ${kindLabel} 版号 ${batch.version}：${items.map((i) => `${i.order}:${i.file}@${i.version}`).join(' ')}`)
    this.emit()
    void this.produce(batch)
    return batch
  }

  cancelBatch(id: string): void {
    const batch = this.getBatch(id)
    if (!batch || batch.status !== 'producing') return
    this.cancelFlags.add(id)
    this.controls.get(id)?.abort()
    batch.status = 'cancelled'
    batch.progress = { ...batch.progress, phase: 'done', detail: '已取消：制作中止，本批不生成成品' }
    this.recordWindowFrameMax(batch, performance.now())
    this.pushEvent('batch-cancel', `${id} 用户取消；已中止抓取，无成品`)
    this.emit()
  }

  private isCancelled(id: string): boolean {
    return this.cancelFlags.has(id)
  }

  private async fetchWav(
    file: string,
    signal: AbortSignal,
    onBytes: (delta: number) => void,
  ): Promise<ArrayBuffer> {
    const response = await fetch(`./samples/${file}`, { signal, cache: 'no-store' })
    if (!response.ok || !response.body) throw new Error(`抓取 ${file} 失败：HTTP ${response.status}`)
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        total += value.length
        onBytes(value.length)
      }
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.length
    }
    return merged.buffer
  }

  private async produce(batch: BatchRecord): Promise<void> {
    const controller = new AbortController()
    this.controls.set(batch.id, controller)
    const { items } = batch
    try {
      const sampleRate = this.manifest.sampleRate
      const pcmParts: Uint8Array[] = []
      let pcmTotal = 0
      let receivedBytes = 0

      for (let i = 0; i < items.length; i++) {
        if (this.isCancelled(batch.id)) {
          this.finishCancelled(batch)
          return
        }
        const item = items[i]
        const expectedFileBytes = 44 + Math.round(item.durationSec * sampleRate * 2)
        let segmentReceived = 0
        batch.progress = {
          ...batch.progress,
          phase: 'fetch',
          doneSegments: i,
          detail: `抓取第 ${i + 1}/${items.length} 段 · ${item.file}（${item.version} · ${item.markerHz}Hz）`,
        }

        const wav = await this.fetchWav(item.file, controller.signal, (delta) => {
          segmentReceived += delta
          receivedBytes += delta
          // 进度原地变异；LiveProgress 组件以 rAF 直读，不触发 React 渲染
          batch.progress = {
            ...batch.progress,
            receivedBytes,
            percent: this.computePercent(i, items.length, Math.min(1, segmentReceived / expectedFileBytes)),
            detail: `抓取第 ${i + 1}/${items.length} 段 · ${item.file} · ${(receivedBytes / 1048576).toFixed(1)} MiB`,
          }
        })

        if (this.isCancelled(batch.id)) {
          this.finishCancelled(batch)
          return
        }

        const parsed = extractPcm16(wav)
        if (parsed.sampleRate !== sampleRate) {
          throw new Error(`${item.file} 采样率 ${parsed.sampleRate} 与名册 ${sampleRate} 不一致`)
        }
        pcmParts.push(parsed.pcm)
        pcmTotal += parsed.pcm.length

        batch.progress = {
          ...batch.progress,
          phase: 'assemble',
          percent: this.computePercent(i, items.length, 1),
          detail: `已锁定第 ${i + 1}/${items.length} 段 PCM · ${item.file}`,
        }
        // 段间让出主线程，保证画面更新与取消点击及时响应
        await yieldToUI()
      }

      if (this.isCancelled(batch.id)) {
        this.finishCancelled(batch)
        return
      }

      // 统一新头 + 各段原始 PCM 部件零重编码拼接；Blob 直接持有各段缓冲引用
      const header = buildWavHeader(pcmTotal, sampleRate)
      const blob = new Blob([header, ...pcmParts], { type: 'audio/wav' })
      const fileName = `交班批次_${batch.version}_${items.length}段_${batch.id}.wav`
      const blobUrl = URL.createObjectURL(blob)
      batch.artifact = {
        blobUrl,
        fileName,
        size: 44 + pcmTotal,
        durationSec: items.reduce((sum, i) => sum + i.durationSec, 0),
        segmentCount: items.length,
      }
      batch.status = 'done'
      batch.readyAtPerf = performance.now()
      batch.progress = { ...batch.progress, phase: 'done', percent: 100, doneSegments: items.length, detail: `成品可下载：${fileName}` }
      this.recordWindowFrameMax(batch, batch.readyAtPerf)
      this.pushEvent('batch-done', `${batch.id} 成品 ${fileName} ${batch.artifact.size}B / ${batch.artifact.durationSec}s / 制作窗帧峰 ${batch.frameMaxGapMs}ms`)
      this.emit()
    } catch (error) {
      if (this.isCancelled(batch.id) || controller.signal.aborted) {
        this.finishCancelled(batch)
        return
      }
      batch.status = 'error'
      batch.error = error instanceof Error ? error.message : String(error)
      batch.progress = { ...batch.progress, phase: 'done', detail: `制作失败：${batch.error}` }
      this.recordWindowFrameMax(batch, performance.now())
      this.pushEvent('batch-error', `${batch.id} ${batch.error}`)
      this.emit()
    } finally {
      this.controls.delete(batch.id)
    }
  }

  // 每段等权：按该段抓取字节比例折算总进度（拼接为零拷贝瞬时完成）
  private computePercent(segmentIndex: number, total: number, fetchFraction: number): number {
    const within = Math.max(0, Math.min(1, fetchFraction))
    return Math.min(99, Math.round(((segmentIndex + within) / total) * 100))
  }

  private finishCancelled(batch: BatchRecord): void {
    batch.artifact = null
    if (batch.status !== 'cancelled') {
      batch.status = 'cancelled'
      batch.progress = { ...batch.progress, phase: 'done', detail: '已取消：制作中止，本批不生成成品' }
      this.recordWindowFrameMax(batch, performance.now())
      this.pushEvent('batch-cancel', `${batch.id} 制作循环确认取消，无成品`)
    }
    this.controls.delete(batch.id)
    this.emit()
  }

  private maxGapBetween(start: number, end: number): number {
    let max = 0
    for (const sample of this.frameSamples) {
      if (sample.at >= start - 16 && sample.at <= end + 16 && sample.gap > max) max = sample.gap
    }
    return Math.round(max * 10) / 10
  }

  // 结算一个批次窗口的帧峰，并汇总到预算口径（供界面顶部指标与报告使用）
  private recordWindowFrameMax(batch: BatchRecord, endPerf: number): number {
    const max = this.maxGapBetween(batch.startedAtPerf, endPerf)
    batch.frameMaxGapMs = max
    if (max > this.budgetFrameMaxMs) this.budgetFrameMaxMs = max
    return max
  }

  // —— rAF 画面节拍监测 ——
  private frameLoop = (timestamp: number): void => {
    if (this.lastFrameAt !== null) {
      const gap = timestamp - this.lastFrameAt
      this.frameLastGapMs = Math.round(gap * 10) / 10
      if (gap > this.frameMaxGapMs) this.frameMaxGapMs = gap
      this.frameSamples.push({ at: timestamp, gap })
      if (this.frameSamples.length > 2400) this.frameSamples.splice(0, this.frameSamples.length - 2400)
    }
    this.lastFrameAt = timestamp
    requestAnimationFrame(this.frameLoop)
  }

  getFrameSamples(): FrameSample[] {
    return [...this.frameSamples]
  }

  getFrameBudget(): number {
    return FRAME_BUDGET_MS
  }

  // —— 试听 / 成品复听 ——
  private ensureGraph(): Promise<AudioGraph> {
    this.graphPromise ??= (async () => {
      const context = new AudioContext()
      await context.resume()
      await context.audioWorklet.addModule('./worklet/output-meter.js')
      const monitor = new AudioWorkletNode(context, 'output-meter', { outputChannelCount: [1] })
      monitor.port.onmessage = (event: MessageEvent<{ frame: number; audioEndSec: number; power: number; hz: number }>) => {
        // 高频计量帧只入数组，不触发 React 渲染；LiveMeter 以 rAF 直读
        this.meter.push({
          at: performance.now(),
          audioEndSec: event.data.audioEndSec,
          power: event.data.power,
          hz: event.data.hz,
          band: classifyBand(event.data.power, event.data.hz),
        })
        if (this.meter.length > 3000) this.meter.shift()
      }
      monitor.connect(context.destination)
      this.liveContext = context
      return { context, monitor }
    })()
    return this.graphPromise
  }

  private async decodeFile(file: string): Promise<AudioBuffer> {
    const cached = this.bufferCache.get(file)
    if (cached) return cached
    const graph = await this.ensureGraph()
    const response = await fetch(`./samples/${file}`, { cache: 'no-store' })
    const bytes = await response.arrayBuffer()
    const buffer = await graph.context.decodeAudioData(bytes)
    this.bufferCache.set(file, buffer)
    return buffer
  }

  private haltSources(): void {
    for (const node of this.sources) {
      node.onended = null
      try {
        node.stop()
      } catch {
        // 已停止的节点重复 stop 忽略
      }
    }
    this.sources.clear()
  }

  private async playItem(item: RosterItem, kind: PlaybackState['kind'], batchId: string | null): Promise<void> {
    const token = ++this.playbackToken
    this.replayPendingId = null
    this.haltSources()
    const graph = await this.ensureGraph()
    if (this.playbackToken !== token) return
    const buffer = await this.decodeFile(item.file)
    if (this.playbackToken !== token) return

    const node = graph.context.createBufferSource()
    node.buffer = buffer
    node.connect(graph.monitor)
    this.sources.add(node)
    this.playback = {
      kind,
      order: item.order,
      batchId,
      file: item.file,
      status: 'playing',
      startedAtPerf: performance.now(),
      stopAudioClock: null,
    }
    node.onended = () => {
      this.sources.delete(node)
      if (this.playbackToken !== token) return
      if (this.playback.kind === kind && this.playback.batchId === batchId && this.playback.status === 'playing') {
        this.playback = { ...this.playback, status: 'ended' }
        this.emit()
      }
    }
    node.start()
    this.pushEvent('play', `${kind === 'batch' ? '复听批次' : '试听段落'} ${item.file}（${item.version}/${item.markerHz}Hz）`)
    this.emit()
  }

  async playSegment(order: number): Promise<void> {
    const item = this.roster.find((r) => r.order === order)
    if (!item) return
    await this.playItem(item, 'segment', null)
  }

  async playDraft(): Promise<void> {
    const draft = this.manifest.pendingDraft
    await this.playItem({ ...draft }, 'segment', null)
  }

  async replayBatch(id: string): Promise<void> {
    const batch = this.getBatch(id)
    if (!batch?.artifact) return
    // 同一批次正在播放，或其复听仍在异步解码/起声中：再点一次=停止/取消
    if (
      (this.playback.kind === 'batch' && this.playback.batchId === id && this.playback.status === 'playing') ||
      this.replayPendingId === id
    ) {
      this.stopPlayback()
      return
    }
    const token = ++this.playbackToken
    this.haltSources()
    this.replayPendingId = id
    try {
      const graph = await this.ensureGraph()
      if (this.playbackToken !== token) {
        if (this.replayPendingId === id) this.replayPendingId = null
        return
      }
      const response = await fetch(batch.artifact.blobUrl)
      const bytes = await response.arrayBuffer()
      const buffer = await graph.context.decodeAudioData(bytes)
      if (this.playbackToken !== token) {
        if (this.replayPendingId === id) this.replayPendingId = null
        return
      }

      const node = graph.context.createBufferSource()
      node.buffer = buffer
      node.connect(graph.monitor)
      this.sources.add(node)
      this.playback = {
        kind: 'batch',
        order: null,
        batchId: id,
        file: batch.artifact.fileName,
        status: 'playing',
        startedAtPerf: performance.now(),
        stopAudioClock: null,
      }
      node.onended = () => {
        this.sources.delete(node)
        if (this.playbackToken !== token) return
        if (this.playback.kind === 'batch' && this.playback.batchId === id && this.playback.status === 'playing') {
          this.playback = { ...this.playback, status: 'ended' }
          this.emit()
        }
      }
      node.start()
      this.replayPendingId = null
      this.pushEvent('replay-batch', `${id} 成品复听 ${batch.artifact.fileName}`)
      this.emit()
    } catch (error) {
      if (this.replayPendingId === id) this.replayPendingId = null
      throw error
    }
  }

  // 全局停止（校听台「停止」按钮同时停止名册试听与成品复听；不影响批次制作）
  stopPlayback(): void {
    ++this.playbackToken
    this.replayPendingId = null
    this.haltSources()
    this.playback = {
      ...this.playback,
      status: 'stopped',
      stopAudioClock: this.liveContext?.currentTime ?? null,
    }
    this.pushEvent('playback-stop', '停止试听/复听')
    this.emit()
  }

  // 停止后按 AudioContext 音频时钟严格判定：窗起点晚于停止时刻的有声完整窗
  audibleAfterStopByAudioClock(): HandoverMeterFrame[] {
    const stopClock = this.playback.stopAudioClock
    if (stopClock === null) return []
    return this.meter.filter((f) => f.band !== 'silent' && f.audioEndSec - 0.025 >= stopClock)
  }
}
