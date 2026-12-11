import type http from 'node:http'

export const NET_PROFILE: {
  throughputBytesPerSec: number
  rttMs: number
  secondSegmentExtraMs: number
  chunkBytes: number
}

export interface ShapedRequestEntry {
  path: string
  ttfbMs: number
  bytesSent: number
  bytesTotal: number
  aborted: boolean
  finished: boolean
  startedAt: string
}

export const requestLog: ShapedRequestEntry[]
export function resetRequestLog(): void
export function isShapedAudio(pathname: string): boolean
export function audioTtfbMs(pathname: string): number
export function serveShapedAudio(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
): Promise<void>
