import type { Connect, Plugin } from 'vite'
import http from 'node:http'
import { isShapedAudio, serveShapedAudio } from './server/shape-audio.mjs'

export function shapedAudioPlugin(): Plugin {
  return {
    name: 'shaped-audio',
    apply: 'serve' as const,
    configureServer(server: import('vite').ViteDevServer) {
      const publicDir = server.config.publicDir
      server.middlewares.use(async (req: Connect.IncomingMessage, res: http.ServerResponse, next: Connect.NextFunction) => {
        if (!req.url) return next()
        const pathname = new URL(req.url, 'http://local').pathname
        if (!isShapedAudio(pathname)) return next()
        if (typeof publicDir !== 'string') return next()
        await serveShapedAudio(req, res, publicDir + pathname)
      })
    },
  }
}
