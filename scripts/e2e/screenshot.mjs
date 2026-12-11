// 界面截图（人工复核用）：记录首屏（读稿门控）与完整校听+签认后的界面。
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..', '..')
const srv = spawn(process.execPath, [join(ROOT, 'server', 'throttle-server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: '8765' },
  stdio: 'ignore',
})
await new Promise((r) => setTimeout(r, 800))
try {
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } })
  await page.goto('http://127.0.0.1:8765/')
  await page.waitForSelector('[data-testid="play-R2"]')
  await page.screenshot({ path: join(here, 'results', 'initial.png'), fullPage: true })

  await page.check('#read-ack')
  await page.click('[data-testid="play-R2"]')
  await page.waitForFunction(() => !document.querySelector('[data-testid="sign"]').disabled)
  await page.click('[data-testid="sign"]')
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(here, 'results', 'finished.png'), fullPage: true })
  await browser.close()
  console.log('截图已写出到 scripts/e2e/results/')
} finally {
  srv.kill()
}
