// 共享的网络成型逻辑：4 Mbps 带宽、100ms 往返、第二段录音额外 350ms 延迟。
// 同时被生产静态服务器（throttle-server.mjs）与 Vite 开发插件使用，
// 保证 `npm run dev` 与静态发布版面对完全相同的网络条件。
import { readFile } from 'node:fs/promises'

export const NET_PROFILE = {
  // 4 Mbps = 500000 字节/秒
  throughputBytesPerSec: 4_000_000 / 8,
  rttMs: 100,
  secondSegmentExtraMs: 350,
  chunkBytes: 8 * 1024,
}

// 校听台只会请求 /samples 下的 wav；仅对这些音频流做成型，其它静态资源直发。
export function isShapedAudio(pathname) {
  return /^\/samples\/.+\.wav$/.test(pathname)
}

// 第一段（*-a.wav）：100ms TTFB；第二段（*-b.wav）：100+350ms TTFB。
export function audioTtfbMs(pathname) {
  const isSecondSegment = /-b\.wav$/.test(pathname)
  return NET_PROFILE.rttMs + (isSecondSegment ? NET_PROFILE.secondSegmentExtraMs : 0)
}

export const requestLog = []

export function resetRequestLog() {
  requestLog.length = 0
}

// 以固定速率把 body 分块推给客户端；客户端中断时记录实际送达字节，供校听核对。
export function serveShapedAudio(req, res, filePath) {
  return new Promise((resolve) => {
    const pathname = new URL(req.url ?? '/', 'http://local').pathname
    const entry = {
      path: pathname,
      ttfbMs: audioTtfbMs(pathname),
      bytesSent: 0,
      bytesTotal: 0,
      aborted: false,
      finished: false,
      startedAt: new Date().toISOString(),
    }
    requestLog.push(entry)

    let settled = false
    const finish = (aborted) => {
      if (settled) return
      settled = true
      entry.aborted = aborted
      entry.finished = !aborted
      clearInterval(timer)
      clearTimeout(startTimer)
      resolve()
    }

    // 客户端 abort 后写套接字可能触发 EPIPE，按中断收口即可
    res.on('error', () => finish(true))

    let timer = null
    const startTimer = setTimeout(async () => {
      let body
      try {
        body = await readFile(filePath)
      } catch {
        res.statusCode = 404
        res.end()
        finish(false)
        return
      }
      if (req.destroyed) {
        finish(true)
        return
      }
      entry.bytesTotal = body.length
      res.writeHead(200, {
        'Content-Type': 'audio/wav',
        'Content-Length': body.length,
        // 冷开校听不允许浏览器缓存掩盖网络行为
        'Cache-Control': 'no-store',
        'X-Shaped-TTFB-ms': String(entry.ttfbMs),
      })
      let offset = 0
      const step = () => {
        if (req.destroyed) {
          finish(true)
          return
        }
        const slice = body.subarray(offset, offset + NET_PROFILE.chunkBytes)
        offset += slice.length
        entry.bytesSent += slice.length
        res.write(slice)
        if (offset >= body.length) {
          res.end()
          finish(false)
        }
      }
      const intervalMs = (NET_PROFILE.chunkBytes / NET_PROFILE.throughputBytesPerSec) * 1000
      timer = setInterval(step, intervalMs)
      step()
    }, entry.ttfbMs)

    req.on('close', () => {
      if (!settled) finish(true)
    })
  })
}
