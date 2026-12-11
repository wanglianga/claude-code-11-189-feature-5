// 静态发布版服务器：托管 release/，对样本音频施加与开发态一致的网络成型。
// 零第三方依赖，直接 node server/throttle-server.mjs 运行。
import http from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { join, normalize, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isShapedAudio, serveShapedAudio, requestLog, resetRequestLog } from './shape-audio.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const ROOT = normalize(join(here, '..', 'release'))
const PORT = Number(process.env.PORT ?? 8765)
const HOST = process.env.HOST ?? '127.0.0.1'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url ?? '/', `http://${HOST}`).pathname

  if (pathname === '/__requests') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(requestLog, null, 2))
    return
  }
  if (pathname === '/__reset-log') {
    resetRequestLog()
    res.writeHead(204)
    res.end()
    return
  }

  if (isShapedAudio(pathname)) {
    const file = join(ROOT, decodeURIComponent(pathname))
    if (!file.startsWith(ROOT)) {
      res.writeHead(403)
      res.end()
      return
    }
    await serveShapedAudio(req, res, file)
    return
  }

  let rel = decodeURIComponent(pathname)
  if (rel === '/') rel = '/index.html'
  const file = normalize(join(ROOT, rel))
  if (!file.startsWith(ROOT)) {
    res.writeHead(403)
    res.end()
    return
  }
  try {
    const info = await stat(file)
    if (!info.isFile()) throw new Error('not a file')
    const body = await readFile(file)
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    })
    res.end(body)
  } catch {
    // SPA 回退
    const fallback = await readFile(join(ROOT, 'index.html'))
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' })
    res.end(fallback)
  }
})

server.listen(PORT, HOST, () => {
  console.log(`校听台静态发布版：http://${HOST}:${PORT}/（4Mbps / RTT 100ms / 第二段 +350ms）`)
})
