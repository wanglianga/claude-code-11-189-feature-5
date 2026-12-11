// 交班批次制作领域类型：正式交班记录（八段一分钟）与同名未签新稿。

export interface RosterItem {
  /** 班内顺序（1..8），也是批次拼接顺序 */
  order: number
  /** 样本逻辑 id，如 archive-0 / archive-replacement */
  id: string
  /** public/samples 下的 wav 文件名 */
  file: string
  /** 段落标题（界面展示） */
  title: string
  /** 版号：正式记录 R2；补签更正稿 R3 */
  version: string
  /** 单段时长（秒） */
  durationSec: number
  /** 顺序/版本声标频率（Hz），用于机读核对 */
  markerHz: number
  /** 是否为补签进来的新稿 */
  draft?: boolean
}

export interface PendingDraft extends RosterItem {
  /** 更正的是正式记录中的第几段 */
  targetOrder: number
  note: string
}

export interface HandoverManifest {
  shift: string
  recordName: string
  segmentSeconds: number
  totalSeconds: number
  sampleRate: number
  channels: number
  bitsPerSample: number
  formalVersion: string
  segments: RosterItem[]
  pendingDraft: PendingDraft
}

export type BatchKind = 'short' | 'full' | 'custom'
export type BatchStatus = 'producing' | 'done' | 'cancelled' | 'error'

export interface BatchProgress {
  phase: 'fetch' | 'assemble' | 'done'
  percent: number
  doneSegments: number
  totalSegments: number
  /** 网络已收字节（仅抓取阶段） */
  receivedBytes: number
  /** 预期音频字节总量（PCM） */
  totalPcmBytes: number
  detail: string
}

export interface BatchArtifact {
  blobUrl: string
  fileName: string
  size: number
  durationSec: number
  segmentCount: number
}

export interface HandoverEvent {
  at: number
  kind: string
  detail?: string
}

export interface BatchRecord {
  id: string
  seq: number
  kind: BatchKind
  kindLabel: string
  /** 按下制作瞬间的记录版号（快照的一部分） */
  version: string
  createdAt: number
  /** 页面 performance 时钟：制作起点 / 成品就绪点，供帧预算与等待计量 */
  startedAtPerf: number
  readyAtPerf: number | null
  /** 按下制作时冻结的录音与顺序；之后补签/换稿都不改变它 */
  items: RosterItem[]
  status: BatchStatus
  progress: BatchProgress
  artifact: BatchArtifact | null
  /** 本批次制作窗口内 rAF 相邻帧间隔峰值（ms），预算 180ms */
  frameMaxGapMs: number | null
  error?: string
}

export type PlaybackKind = 'segment' | 'batch' | null
export type PlaybackStatus = 'idle' | 'playing' | 'stopped' | 'ended'

export interface PlaybackState {
  kind: PlaybackKind
  order: number | null
  batchId: string | null
  file: string | null
  status: PlaybackStatus
  startedAtPerf: number | null
  /** 停止动作时的 AudioContext 时钟（秒），用于严格判定补播 */
  stopAudioClock: number | null
}

export interface HandoverMeterFrame {
  at: number
  audioEndSec: number
  power: number
  hz: number
  band: string
}

export interface HandoverSnapshot {
  correctionSigned: boolean
  correctionSignedAt: number | null
  /** 当前名册版号：未补签 R2；补签后新批次按 R3 制作 */
  recordVersion: string
  roster: RosterItem[]
  batches: BatchRecord[]
  playback: PlaybackState
  meter: HandoverMeterFrame[]
  events: HandoverEvent[]
  frameLastGapMs: number
  frameMaxGapMs: number
}

export const FRAME_BUDGET_MS = 180
