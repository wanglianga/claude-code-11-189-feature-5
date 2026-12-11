// 校听领域类型与稿件清单
export type VersionId = 'R1' | 'R2'

export interface VersionSpec {
  id: VersionId
  label: string
  files: [string, string]
  markerHz: [number, number]
}

export interface Manifest {
  scriptName: string
  title: string
  segmentMs: number
  sampleRate: number
  segments: { index: 1 | 2; role: string; text: string }[]
  versions: VersionSpec[]
}

export type EngineState = 'idle' | 'loading' | 'playing' | 'stopped' | 'finished'

// 单次音频抓取的完整轨迹：换版中止时 bytesReceived 即“已传到浏览器却未播放”的计量来源
export interface FetchTrace {
  id: number
  url: string
  version: VersionId
  segment: 1 | 2
  requestedAt: number
  headersAt?: number
  ttfbMs?: number
  bytesReceived: number
  bytesTotal?: number
  completed: boolean
  aborted: boolean
  status?: number
}

// worklet 上报帧，附浏览器侧 performance.now() 到达时间与音频时钟窗边界
export interface MeterFrame {
  at: number
  frame: number
  audioEndSec: number
  power: number
  hz: number
  band: VersionId | 'silent' | 'unknown'
}

export interface TimelineEvent {
  at: number
  kind: string
  detail?: string
}

export interface Signature {
  version: VersionId
  scriptName: string
  signedAt: number
  finishedAt: number
  onsetMs: number
  seamGapMs: number
}

export interface EngineSnapshot {
  state: EngineState
  activeVersion: VersionId | null
  finishedVersion: VersionId | null
  currentSegment: 0 | 1 | 2
  signableVersion: VersionId | null
  onsetMs: number | null
  seamGapMs: number | null
  traces: FetchTrace[]
  meter: MeterFrame[]
  events: TimelineEvent[]
  signatures: Signature[]
  lastReject: string | null
  // 换版/停止动作发生时的 AudioContext 时钟（秒），用于按音频时钟而非消息到达时间判定
  switchAudioClock: number | null
  stopAudioClock: number | null
}
