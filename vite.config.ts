import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { shapedAudioPlugin } from './vite-plugin-shaped-audio'

export default defineConfig({
  // 相对路径，便于静态发布版整体拷贝到任意子路径
  base: './',
  plugins: [react(), shapedAudioPlugin()],
  build: {
    outDir: 'release',
    // 单页小应用，关掉文件名哈希之外的多余产物，保持 release/ 简洁可复核
    assetsInlineLimit: 0,
  },
  server: {
    host: '127.0.0.1',
  },
})
