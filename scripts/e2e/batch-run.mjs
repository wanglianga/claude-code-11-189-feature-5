// 交班批次制作端到端验收（Playwright + 本机 Chromium 1255，4 倍 CPU 降速）。
//
// 同一浏览器窗口 / 同一页面会话完成题面全部场景：
//   1. 短批（前两段 R2）：边试听第 1 段边制作；记录首次可打开成品等待与峰值内存；
//      rAF 相邻画面更新间隔全程 ≤ 180ms；下载实际 WAV 并断网（离线上下文 + file://）
//      核对 120s / [200,240] / 版号。
//   2. 制作中取消整班：状态立即取消、永远无下载锚点/成品；服务端见中止请求。
//   3. 换稿：整班制作进行到第 3 段时补签 R3 更正稿；该批快照仍为 R2 八段，
//      下载文件核对 480s / 200..480 顺序 / 无 760 混入。
//   4. 重开一批（补签后整班 R3）：先起听第 1 段，制作到第 4 段时点击全局「停止」，
//      核对试听按音频时钟无补播、停止可响应；记录整班等待与峰值内存；
//      下载核对 480s / [200,760,280..480] / R3 归属；断网浏览器复核。
//   5. 批次归属总核对 + 服务端请求交叉核对 + 截图 + batch-report.json。
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  analyzeWavFile,
  verifyFormalR2,
  verifyResignedR3,
  verifyShortR2,
} from './wav-check.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..', '..')
const RESULTS = join(here, 'results')
const DOWNLOADS = join(RESULTS, 'downloads')
const BASE = 'http://127.0.0.1:8765'
const FRAME_BUDGET_MS = 180
const CPU_RATE = 4

const failures = []
const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail: String(detail) })
  if (ok) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`)
  else {
    failures.push(name)
    console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startServer() {
  const child = spawn(process.execPath, [join(ROOT, 'server', 'throttle-server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, PORT: '8765', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + '/__requests')
      if (r.ok) return child
    } catch {}
    await sleep(100)
  }
  throw new Error('throttle-server 启动失败')
}

// —— 内存采样：/proc 扫描 Chromium 进程 VmRSS（250ms） ——
function startMemSampler() {
  const samples = []
  const timer = setInterval(() => {
    try {
      let rssMax = 0
      let rssSum = 0
      let procs = 0
      for (const pid of readdirSync('/proc')) {
        if (!/^\d+$/.test(pid)) continue
        let cmd = ''
        try {
          cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ')
        } catch {
          continue
        }
        if (!/ms-playwright|chrome-linux64\/chrome|throttle-server/.test(cmd)) continue
        let rss = 0
        try {
          const status = readFileSync(`/proc/${pid}/status`, 'utf8')
          const m = status.match(/VmRSS:\s+(\d+)\s+kB/)
          if (m) rss = Number(m[1]) * 1024
        } catch {}
        rssMax = Math.max(rssMax, rss)
        rssSum += rss
        procs++
      }
      samples.push({ t: Date.now(), rssMax, rssSum, procs })
    } catch {}
  }, 250)
  return {
    samples,
    stop: () => clearInterval(timer),
    peak: (t0, t1) => {
      const inWin = samples.filter((s) => s.t >= t0 && s.t <= t1)
      const pick = (k) => (inWin.length ? Math.max(...inWin.map((s) => s[k])) : 0)
      return {
        rssMaxPeakMB: +(pick('rssMax') / 1048576).toFixed(1),
        rssSumPeakMB: +(pick('rssSum') / 1048576).toFixed(1),
        samples: inWin.length,
      }
    },
  }
}

async function waitForAnchor(page, id, timeoutMs = 120000) {
  const selector = `[data-testid="batch-download-${id}"]`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await page.locator(selector).count()) > 0) return true
    await sleep(200)
  }
  return false
}

async function waitForBatchStatus(page, id, status, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const s = await page.evaluate((bid) => window.__handover.getBatch(bid)?.status, id)
    if (s === status) return true
    await sleep(100)
  }
  return false
}

// 等待批次复听真正进入 playing，且出现 startedAtPerf 之后的新鲜目标声标帧
// （避免把之前名册试听残留在 meter 数组里的旧帧误判为复听输出）
async function waitReplayHeard(page, id, expectedHz, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const hz = await page.evaluate(
      ({ bid, want }) => {
        const h = window.__handover
        const pb = h.getPlayback()
        if (pb.kind !== 'batch' || pb.batchId !== bid || pb.status !== 'playing') return null
        const start = pb.startedAtPerf ?? 0
        const f = [...h.getMeter()].reverse().find(
          (x) => x.at >= start - 50 && Math.abs(x.hz - want) <= 45 && x.power > 0.01,
        )
        return f ? f.hz : null
      },
      { bid: id, want: expectedHz },
    )
    if (hz !== null) return hz
    await sleep(250)
  }
  return null
}

async function waitPlaybackStatus(page, status, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const s = await page.evaluate(() => window.__handover.getPlayback().status)
    if (s === status) return true
    await sleep(100)
  }
  return false
}

async function frameWindowStats(page, startPerf, endPerf) {
  return page.evaluate(
    ([s, e]) => {
      const samples = window.__frameAudit.samples
      const win = samples.filter((x) => x.at >= s - 16 && x.at <= e + 16)
      const gaps = win.map((x) => x.gap)
      const max = gaps.length ? Math.max(...gaps) : 0
      return {
        frames: win.length,
        maxGapMs: +max.toFixed(1),
        overBudget: win.filter((x) => x.gap > 180).length,
        top: gaps.sort((a, b) => b - a).slice(0, 6).map((x) => +x.toFixed(1)),
      }
    },
    [startPerf, endPerf],
  )
}

async function twoFramesNow(page) {
  return page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())))),
  )
}

async function downloadBatch(page, id, destName) {
  const selector = `[data-testid="batch-download-${id}"]`
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    page.click(selector),
  ])
  const suggested = download.suggestedFilename()
  const dest = join(DOWNLOADS, destName)
  await download.saveAs(dest)
  return { dest, suggested }
}

async function offlineVerify(browser, wavPath, expectedSeq, expectedDuration) {
  const offCtx = await browser.newContext({ offline: true })
  try {
    const offPage = await offCtx.newPage()
    await offPage.goto('file://' + join(here, 'offline-verify.html'), { waitUntil: 'load' })
    const netBlocked = await offPage.evaluate(async () => {
      try {
        await fetch('http://127.0.0.1:8765/__requests', { cache: 'no-store' })
        return false
      } catch {
        return true
      }
    })
    await offPage.setInputFiles('#file', wavPath)
    await offPage.waitForFunction(() => window.__wavVerify !== null, null, { timeout: 60000 })
    const v = await offPage.evaluate(() => window.__wavVerify)
    // 字面意义的“断网打开实际下载的文件”：离线上下文直接导航到 file:// wav
    let nativeOpen = null
    try {
      const p2 = await offCtx.newPage()
      await p2.goto('file://' + wavPath, { timeout: 20000 })
      await p2.waitForFunction(() => {
        const a = document.querySelector('audio')
        return a && Number.isFinite(a.duration) && a.duration > 0
      }, null, { timeout: 20000 })
      nativeOpen = await p2.evaluate(() => {
        const a = document.querySelector('audio')
        return { durationSec: +a.duration.toFixed(3), readyState: a.readyState }
      })
      await p2.close()
    } catch (e) {
      nativeOpen = { error: String(e.message || e).slice(0, 160) }
    }
    await offPage.close()
    const seqOk = Array.isArray(v.freqSequence) && v.freqSequence.length === expectedSeq.length &&
      v.freqSequence.every((f, i) => Math.abs(f - expectedSeq[i]) <= 1)
    const durOk = Math.abs((v.audioDurationSec ?? v.decodedDurationSec ?? 0) - expectedDuration) < 0.05
    return { netBlocked, verify: v, nativeOpen, seqOk, durOk }
  } catch (e) {
    return { netBlocked: false, verify: null, nativeOpen: null, seqOk: false, durOk: false, error: String(e?.message || e) }
  } finally {
    await offCtx.close()
  }
}

const report = {
  startedAt: new Date().toISOString(),
  environment: {
    node: process.version,
    cpuThrottlingRate: CPU_RATE,
    frameBudgetMs: FRAME_BUDGET_MS,
    headless: true,
    viewport: { width: 1280, height: 1100 },
  },
  checks,
  scenarios: {},
  measured: {},
  failures,
}

await mkdir(DOWNLOADS, { recursive: true })
const server = await startServer()
const mem = startMemSampler()
let browser
let page
let cdp
const heapSamples = []
let heapTimer
try {
  browser = await chromium.launch({
    headless: true,
    args: ['--disable-dev-shm-usage', '--allow-file-access-from-files'],
  })
  report.environment.browserVersion = browser.version()
  const context = await browser.newContext({ viewport: report.environment.viewport })
  // 帧间隔记录器：页面内单一 rAF 采样，覆盖整个会话
  await context.addInitScript(() => {
    window.__frameAudit = { samples: [] }
    let last = null
    const loop = (t) => {
      if (last !== null) window.__frameAudit.samples.push({ at: t, gap: t - last })
      last = t
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  })
  page = await context.newPage()
  cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE })
  await cdp.send('Performance.enable')
  heapTimer = setInterval(() => {
    cdp.send('Performance.getMetrics')
      .then((m) => {
        const h = m.metrics?.find((x) => x.name === 'JSHeapUsedSize')
        if (h) heapSamples.push({ t: Date.now(), heap: h.value })
      })
      .catch(() => {})
  }, 500)

  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e)))

  await page.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="handover-panel"]', { timeout: 15000 })
  // 确定性起点：清除可能的补签持久化后重载
  await page.evaluate(() => localStorage.removeItem('station-handover-correction-signed-v1'))
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="handover-panel"]', { timeout: 15000 })
  await page.waitForFunction(() => window.__handover && window.__handover.getSnapshot().roster.length === 8, null, { timeout: 10000 })

  check('页面无运行时错误', pageErrors.length === 0, pageErrors.join(' | ') || 'none')
  check('4 倍 CPU 降速已通过 CDP 施加', true, `rate=${CPU_RATE}，浏览器 ${report.environment.browserVersion}`)
  check('初始名册为正式 R2 八段', await page.locator('[data-testid="record-version"]').textContent() === 'R2',
    await page.locator('[data-testid="record-version"]').textContent())
  check('八段行与同名未签新稿卡片存在',
    (await page.locator('[data-testid^="roster-row-"]').count()) === 8 &&
    (await page.locator('[data-testid="draft-card"]').count()) === 1)

  // ———————————————— 场景 1：短批（前两段）+ 边试听边制作 ————————————————
  console.log('\n=== 场景 1：短批（前两段 R2），边试听第 1 段边制作 ===')
  const shortPhaseT0 = Date.now()
  await page.click('[data-testid="batch-short"]')
  const shortId = await page.evaluate(() => window.__handover.getSnapshot().batches.at(-1).id)
  const shortStartPerf = await page.evaluate((bid) => window.__handover.getBatch(bid).startedAtPerf, shortId)
  // 同一窗口立即起听第 1 段（60s 声标 200Hz）
  await page.click('[data-testid="handover-play-1"]')
  let shortAudible = false
  for (let i = 0; i < 60; i++) {
    shortAudible = await page.evaluate(() =>
      window.__handover.getMeter().some((f) => Math.abs(f.hz - 200) <= 45 && f.power > 0.01))
    if (shortAudible) break
    await sleep(250)
  }
  check('短批制作期间第 1 段试听实际响起（200Hz 声标）', shortAudible)

  const shortReady = await waitForAnchor(page, shortId, 90000)
  const shortDomEnd = await twoFramesNow(page)
  const shortPhaseT1 = Date.now()
  check('短批成品锚点在超时内出现（可下载）', shortReady, `batch=${shortId}`)

  const shortBatch = await page.evaluate((bid) => {
    const b = window.__handover.getBatch(bid)
    return {
      status: b.status, version: b.version,
      waitMs: +(b.readyAtPerf - b.startedAtPerf).toFixed(0),
      appFrameMax: b.frameMaxGapMs,
      items: b.items.map((i) => ({ order: i.order, file: i.file, version: i.version, markerHz: i.markerHz })),
    }
  }, shortId)
  const shortFrames = await frameWindowStats(page, shortStartPerf, shortDomEnd)
  const shortMem = mem.peak(shortPhaseT0, shortPhaseT1)
  const shortHeap = (() => {
    const w = heapSamples.filter((s) => s.t >= shortPhaseT0 && s.t <= shortPhaseT1)
    return w.length ? +(Math.max(...w.map((s) => s.heap)) / 1048576).toFixed(1) : null
  })()
  report.measured.short = { ...shortBatch, domWindowMs: Math.round(shortDomEnd - shortStartPerf), frames: shortFrames, memory: { ...shortMem, heapPeakMB: shortHeap } }
  console.log('  短批测量：', JSON.stringify(report.measured.short))

  check('短批状态 done 且快照为第 1/2 段 R2（archive-0/1，200/240Hz）',
    shortBatch.status === 'done' && shortBatch.version === 'R2' &&
    shortBatch.items.length === 2 &&
    shortBatch.items[0].file === 'archive-0.wav' && shortBatch.items[0].markerHz === 200 &&
    shortBatch.items[1].file === 'archive-1.wav' && shortBatch.items[1].markerHz === 240,
    JSON.stringify(shortBatch.items))
  check('短批制作窗口任意相邻画面更新间隔 ≤ 180ms（独立 rAF 记录）',
    shortFrames.maxGapMs <= FRAME_BUDGET_MS && shortFrames.overBudget === 0,
    `max=${shortFrames.maxGapMs}ms top=${JSON.stringify(shortFrames.top)} frames=${shortFrames.frames}`)
  check('短批控制台自带帧峰记录一致 ≤ 180ms', (shortBatch.appFrameMax ?? 999) <= FRAME_BUDGET_MS, `${shortBatch.appFrameMax}ms`)
  check('短批首次得到可打开成品等待已记录且合理（2s–60s）',
    shortBatch.waitMs > 2000 && shortBatch.waitMs < 60000, `${shortBatch.waitMs}ms`)
  check('短批峰值内存已采样（RSS/JS 堆）', shortMem.rssMaxPeakMB > 0 && shortHeap !== null,
    `rendererRSSPeak=${shortMem.rssMaxPeakMB}MB jsHeapPeak=${shortHeap}MB`)

  const shortDl = await downloadBatch(page, shortId, 'short-first2-R2.wav')
  check('短批下载文件名含版号 R2 与 2 段', /R2/.test(shortDl.suggested) && /2段|2 段/.test(shortDl.suggested), shortDl.suggested)
  const shortAnalysis = await analyzeWavFile(shortDl.dest)
  const shortProblems = verifyShortR2(shortAnalysis)
  report.scenarios.shortDownload = { suggested: shortDl.suggested, analysis: {
    sizeBytes: shortAnalysis.sizeBytes, durationSec: shortAnalysis.durationSec, freqSequence: shortAnalysis.freqSequence,
    slots: shortAnalysis.slots.map((s) => ({ slot: s.slot, hz: s.dominantHz, confident: s.confident })),
  } }
  check('断网前先做字节级核对：短批 120s / 顺序 [200,240] / 无 760', shortProblems.length === 0, shortProblems.join('；') || `dur=${shortAnalysis.durationSec} seq=${shortAnalysis.freqSequence}`)

  // 短批成品复听（走 Blob 图，机读复听开始后的新鲜 200Hz 首段帧）
  await page.click(`[data-testid="batch-replay-${shortId}"]`)
  const shortReplayHz = await waitReplayHeard(page, shortId, 200)
  check('短批成品复听实际输出首段 200Hz 声标', shortReplayHz !== null && Math.abs(shortReplayHz - 200) <= 45, `hz=${shortReplayHz}`)
  await page.click(`[data-testid="batch-replay-${shortId}"]`) // 再点=停止复听（含解码中 pending 取消）
  const shortReplayStopped = await waitPlaybackStatus(page, 'stopped', 5000)
  check('短批复听可再次点击停止', shortReplayStopped, await page.evaluate(() => window.__handover.getPlayback().status))

  // ———————————————— 场景 2：制作中取消 ————————————————
  console.log('\n=== 场景 2：整班制作中取消，取消后无可用成品 ===')
  await page.click('[data-testid="batch-full"]')
  const cancelId = await page.evaluate(() => window.__handover.getSnapshot().batches.at(-1).id)
  const cancelStartPerf = await page.evaluate((bid) => window.__handover.getBatch(bid).startedAtPerf, cancelId)
  // 等到第 1 段完成、第 2 段抓取在途
  let cancelAt = null
  for (let i = 0; i < 150; i++) {
    cancelAt = await page.evaluate((bid) => window.__handover.getBatch(bid).progress.doneSegments, cancelId)
    if (cancelAt >= 1) break
    await sleep(200)
  }
  const cancelClickWall0 = Date.now()
  await page.click(`[data-testid="batch-cancel-${cancelId}"]`)
  const cancelAck = await waitForBatchStatus(page, cancelId, 'cancelled', 5000)
  const cancelClickWallMs = Date.now() - cancelClickWall0
  const cancelEndPerf = await twoFramesNow(page)
  const cancelFrames = await frameWindowStats(page, cancelStartPerf, cancelEndPerf)
  const cancelCard = await page.evaluate((bid) => {
    const b = window.__handover.getBatch(bid)
    return { status: b.status, artifact: b.artifact, frameMax: b.frameMaxGapMs, items: b.items.map((i) => `${i.order}:${i.file}@${i.version}`) }
  }, cancelId)
  report.scenarios.cancel = { id: cancelId, doneSegmentsAtCancel: cancelAt, ack: cancelAck, clickWallMs: cancelClickWallMs, frames: cancelFrames, card: cancelCard }
  check('取消动作后批次状态立即为 cancelled', cancelAck, `click往返 ${cancelClickWallMs}ms`)
  check('取消批次快照仍是按下时的 R2 八段（归属可追溯）',
    cancelCard.items.length === 8 && cancelCard.items[1].includes('archive-1.wav@R2'), cancelCard.items.join(' '))
  check('取消批次没有 artifact（Blob/URL 不存在）', cancelCard.artifact === null)
  check('取消卡片不渲染下载锚点', (await page.locator(`[data-testid="batch-download-${cancelId}"]`).count()) === 0)
  check('取消卡片展示“已取消·无成品”说明', (await page.locator(`[data-testid="batch-cancelled-note-${cancelId}"]`).count()) === 1)
  await sleep(2500) // 长于任何收尾，确认成品不会迟到
  const stillNoArtifact = await page.evaluate((bid) => window.__handover.getBatch(bid).artifact === null &&
    window.__handover.getBatch(bid).status === 'cancelled', cancelId)
  const stillNoAnchor = (await page.locator(`[data-testid="batch-download-${cancelId}"]`).count()) === 0
  check('取消 2.5s 后仍无可用成品（不会迟到出现）', stillNoArtifact && stillNoAnchor)
  check('取消窗口画面更新间隔 ≤ 180ms', cancelFrames.maxGapMs <= FRAME_BUDGET_MS, `max=${cancelFrames.maxGapMs}ms`)

  // ———————————————— 场景 3：换稿（制作中补签 R3），旧批不夹新稿 ————————————————
  console.log('\n=== 场景 3：整班制作进行中补签 R3 更正稿，核对旧批归属 ===')
  check('换稿前当前名册仍为 R2', (await page.locator('[data-testid="record-version"]').textContent()) === 'R2')
  await page.click('[data-testid="batch-full"]')
  const swapId = await page.evaluate(() => window.__handover.getSnapshot().batches.at(-1).id)
  const swapStartPerf = await page.evaluate((bid) => window.__handover.getBatch(bid).startedAtPerf, swapId)
  let swapSeg = 0
  for (let i = 0; i < 150; i++) {
    swapSeg = await page.evaluate((bid) => window.__handover.getBatch(bid).progress.doneSegments, swapId)
    if (swapSeg >= 2) break // 前两段已完成，第 3 段在途
    await sleep(200)
  }
  const snapshotBeforeSign = await page.evaluate((bid) => {
    const b = window.__handover.getBatch(bid)
    return { version: b.version, order2: b.items[1] }
  }, swapId)
  check('补签前换稿批快照第 2 段为正式 archive-1/R2/240Hz',
    snapshotBeforeSign.version === 'R2' && snapshotBeforeSign.order2.file === 'archive-1.wav' &&
    snapshotBeforeSign.order2.version === 'R2' && snapshotBeforeSign.order2.markerHz === 240,
    JSON.stringify(snapshotBeforeSign.order2))

  await page.click('[data-testid="draft-sign"]')
  await page.waitForFunction(() => document.querySelector('[data-testid="record-version"]')?.textContent?.trim() === 'R3', null, { timeout: 5000 })
  const rosterAfterSign = await page.evaluate(() => {
    const h = window.__handover
    return {
      recordVersion: h.getSnapshot().recordVersion,
      order2: h.getSnapshot().roster[1],
      signDisabled: document.querySelector('[data-testid="draft-sign"]').disabled,
    }
  })
  check('补签后当前名册第 2 段切换为 archive-replacement/R3/760Hz，版号 R3',
    rosterAfterSign.recordVersion === 'R3' && rosterAfterSign.order2.file === 'archive-replacement.wav' &&
    rosterAfterSign.order2.version === 'R3' && rosterAfterSign.order2.markerHz === 760 && rosterAfterSign.signDisabled,
    JSON.stringify({ recordVersion: rosterAfterSign.recordVersion, order2: { file: rosterAfterSign.order2.file, version: rosterAfterSign.order2.version, hz: rosterAfterSign.order2.markerHz } }))

  const snapshotAfterSign = await page.evaluate((bid) => {
    const b = window.__handover.getBatch(bid)
    return { version: b.version, order2: b.items[1], status: b.status }
  }, swapId)
  check('补签动作不改变进行中批次的冻结快照（旧批不夹新稿）',
    snapshotAfterSign.version === 'R2' && snapshotAfterSign.order2.file === 'archive-1.wav' &&
    snapshotAfterSign.order2.markerHz === 240, JSON.stringify(snapshotAfterSign.order2))

  const swapReady = await waitForAnchor(page, swapId, 120000)
  const swapDomEnd = await twoFramesNow(page)
  const swapBatch = await page.evaluate((bid) => {
    const b = window.__handover.getBatch(bid)
    return { status: b.status, version: b.version, waitMs: +(b.readyAtPerf - b.startedAtPerf).toFixed(0), appFrameMax: b.frameMaxGapMs }
  }, swapId)
  const swapFrames = await frameWindowStats(page, swapStartPerf, swapDomEnd)
  report.scenarios.swap = { id: swapId, segAtSign: swapSeg, ...swapBatch, frames: swapFrames }
  check('换稿批正常完成并出现下载锚点', swapReady && swapBatch.status === 'done', `wait=${swapBatch.waitMs}ms`)
  check('换稿批制作窗口帧间隔 ≤ 180ms', swapFrames.maxGapMs <= FRAME_BUDGET_MS, `max=${swapFrames.maxGapMs}ms top=${JSON.stringify(swapFrames.top)}`)

  const swapDl = await downloadBatch(page, swapId, 'swap-mid-sign-R2.wav')
  check('换稿批下载文件名仍为 R2（批次归属按下制作时版号）', /R2/.test(swapDl.suggested) && !/R3/.test(swapDl.suggested), swapDl.suggested)
  const swapAnalysis = await analyzeWavFile(swapDl.dest)
  const swapProblems = verifyFormalR2(swapAnalysis)
  report.scenarios.swap.analysis = { suggested: swapDl.suggested, durationSec: swapAnalysis.durationSec, freqSequence: swapAnalysis.freqSequence, problems: swapProblems }
  check('换稿批实际下载 WAV：480s、八段顺序 200→480、无 760 新稿混入',
    swapProblems.length === 0, swapProblems.join('；') || `seq=${swapAnalysis.freqSequence.join(',')} dur=${swapAnalysis.durationSec}`)
  check('换稿批卡片快照标注第 2 段为 archive-1.wav/R2',
    (await page.locator(`[data-testid="batch-item-${swapId}-2"]`).textContent()).includes('archive-1.wav'))

  // ———————————————— 场景 4：重开一批（R3 整班）+ 制作中停止试听 + 内存/等待 ————————————————
  console.log('\n=== 场景 4：补签后重开整班 R3，制作中停止正在试听的广播 ===')
  await page.click('[data-testid="handover-play-1"]')
  let fullAudible = false
  for (let i = 0; i < 60; i++) {
    fullAudible = await page.evaluate(() =>
      window.__handover.getMeter().some((f) => Math.abs(f.hz - 200) <= 45 && f.power > 0.01))
    if (fullAudible) break
    await sleep(250)
  }
  check('整班制作前试听第 1 段已响起（同一窗口边试听边制作）', fullAudible)

  const fullPhaseT0 = Date.now()
  await page.click('[data-testid="batch-full"]')
  const fullId = await page.evaluate(() => window.__handover.getSnapshot().batches.at(-1).id)
  const fullStartPerf = await page.evaluate((bid) => window.__handover.getBatch(bid).startedAtPerf, fullId)
  let fullSeg = 0
  for (let i = 0; i < 200; i++) {
    fullSeg = await page.evaluate((bid) => window.__handover.getBatch(bid).progress.doneSegments, fullId)
    if (fullSeg >= 3) break // 已完成 3 段，第 4 段在途
    await sleep(200)
  }
  // 制作进行中点击全局「停止」（旧校听台同款停止按钮，同时停试听与复听）
  await page.evaluate(() => { window.__stopMarkPerf = performance.now() })
  const stopClickWall0 = Date.now()
  await page.click('[data-testid="stop"]')
  const stopClickWallMs = Date.now() - stopClickWall0
  await sleep(800) // 长于在途 25ms 监测窗，暴露补播
  const stopInfo = await page.evaluate(() => {
    const h = window.__handover
    const pb = h.getPlayback()
    return {
      status: pb.status,
      stopClock: pb.stopAudioClock,
      audibleAfterByAudioClock: h.audibleAfterStopByAudioClock().length,
      rawAudibleAfter: h.getMeter().filter((f) => f.at > (h.getSnapshot().events.filter((e) => e.kind === 'playback-stop').at(-1) ?? 0) && f.band !== 'silent').length,
    }
  })
  const fullReady = await waitForAnchor(page, fullId, 120000)
  const fullDomEnd = await twoFramesNow(page)
  const fullPhaseT1 = Date.now()
  const fullBatch = await page.evaluate((bid) => {
    const b = window.__handover.getBatch(bid)
    return { status: b.status, version: b.version, waitMs: +(b.readyAtPerf - b.startedAtPerf).toFixed(0), appFrameMax: b.frameMaxGapMs,
      items: b.items.map((i) => ({ order: i.order, file: i.file, version: i.version, markerHz: i.markerHz })) }
  }, fullId)
  const fullFrames = await frameWindowStats(page, fullStartPerf, fullDomEnd)
  const fullMem = mem.peak(fullPhaseT0, fullPhaseT1)
  const fullHeap = (() => {
    const w = heapSamples.filter((s) => s.t >= fullPhaseT0 && s.t <= fullPhaseT1)
    return w.length ? +(Math.max(...w.map((s) => s.heap)) / 1048576).toFixed(1) : null
  })()
  report.measured.full = { ...fullBatch, domWindowMs: Math.round(fullDomEnd - fullStartPerf), frames: fullFrames, stop: { ...stopInfo, clickWallMs: stopClickWallMs, segAtStop: fullSeg }, memory: { ...fullMem, heapPeakMB: fullHeap } }
  console.log('  整班测量：', JSON.stringify(report.measured.full))

  check('制作中点击停止后试听状态为 stopped（停止按钮在制作负载下仍可达可用）', stopInfo.status === 'stopped', `click往返 ${stopClickWallMs}ms`)
  check('停止后无补播（AudioContext 音频时钟严格判定有声完整窗=0）', stopInfo.audibleAfterByAudioClock === 0,
    `音频时钟窗=${stopInfo.audibleAfterByAudioClock} performance原始=${stopInfo.rawAudibleAfter}`)
  check('整班批在停止试听后仍正常完成（制作不受停止影响）', fullReady && fullBatch.status === 'done')
  check('整班快照为补签后 R3 名册：第 2 段 archive-replacement/760，其余顺序段不变',
    fullBatch.version === 'R3' && fullBatch.items.length === 8 &&
    fullBatch.items[1].file === 'archive-replacement.wav' && fullBatch.items[1].markerHz === 760 &&
    fullBatch.items[0].markerHz === 200 && fullBatch.items[2].markerHz === 280 &&
    fullBatch.items[7].markerHz === 480, JSON.stringify(fullBatch.items.map((i) => `${i.order}:${i.file}@${i.markerHz}`)))
  check('整班制作窗口（含中途停止点击）任意相邻画面更新 ≤ 180ms',
    fullFrames.maxGapMs <= FRAME_BUDGET_MS && fullFrames.overBudget === 0,
    `max=${fullFrames.maxGapMs}ms top=${JSON.stringify(fullFrames.top)}`)
  check('整班控制台帧峰记录 ≤ 180ms', (fullBatch.appFrameMax ?? 999) <= FRAME_BUDGET_MS, `${fullBatch.appFrameMax}ms`)
  check('整班首次得到可打开成品等待已记录且合理（10s–90s）',
    fullBatch.waitMs > 10000 && fullBatch.waitMs < 90000, `${fullBatch.waitMs}ms`)
  check('整班峰值内存已采样（RSS/JS 堆）', fullMem.rssMaxPeakMB > 0 && fullHeap !== null,
    `rendererRSSPeak=${fullMem.rssMaxPeakMB}MB jsHeapPeak=${fullHeap}MB`)
  check('整班峰值内存高于短批（八段产物/缓冲更多）——仅记录趋势',
    fullMem.rssMaxPeakMB >= report.measured.short.memory.rssMaxPeakMB * 0.9,
    `短批RSS峰=${report.measured.short.memory.rssMaxPeakMB}MB 整班RSS峰=${fullMem.rssMaxPeakMB}MB`)

  const fullDl = await downloadBatch(page, fullId, 'full-shift-R3-after-resign.wav')
  check('整班下载文件名含 R3 与 8 段', /R3/.test(fullDl.suggested) && /8段|8 段/.test(fullDl.suggested), fullDl.suggested)
  const fullAnalysis = await analyzeWavFile(fullDl.dest)
  const fullProblems = verifyResignedR3(fullAnalysis)
  report.scenarios.reopenFull = { id: fullId, suggested: fullDl.suggested, analysis: {
    sizeBytes: fullAnalysis.sizeBytes, durationSec: fullAnalysis.durationSec, freqSequence: fullAnalysis.freqSequence,
    slots: fullAnalysis.slots.map((s) => ({ slot: s.slot, hz: s.dominantHz, confident: s.confident })),
    slotPower: fullAnalysis.slotPower,
  }, problems: fullProblems }
  check('重开整班实际下载 WAV：480s、次序 [200,760,280..480]、第2段确为 R3 新稿',
    fullProblems.length === 0, fullProblems.join('；') || `seq=${fullAnalysis.freqSequence.join(',')}`)

  // 整班成品复听（Blob，应先听到复听开始后的首段 200Hz 新鲜帧）
  await page.click(`[data-testid="batch-replay-${fullId}"]`)
  const fullReplayHz = await waitReplayHeard(page, fullId, 200, 20000)
  check('整班成品复听输出首段 200Hz（成品可在页面内复听）', fullReplayHz !== null && Math.abs(fullReplayHz - 200) <= 45, `hz=${fullReplayHz}`)
  await page.click(`[data-testid="batch-replay-${fullId}"]`)
  const fullReplayStopped = await waitPlaybackStatus(page, 'stopped', 5000)
  check('整班复听可停止', fullReplayStopped, await page.evaluate(() => window.__handover.getPlayback().status))

  // ———————————————— 断网打开实际下载文件（离线上下文 + file://） ————————————————
  console.log('\n=== 断网打开实际下载的文件（offline context + file://） ===')
  const offlineShort = await offlineVerify(browser, shortDl.dest, [200, 240], 120)
  report.scenarios.offlineShort = { netBlocked: offlineShort.netBlocked, seqOk: offlineShort.seqOk, durOk: offlineShort.durOk,
    freqSequence: offlineShort.verify?.freqSequence, audioDuration: offlineShort.verify?.audioDurationSec, decodedDuration: offlineShort.verify?.decodedDurationSec,
    nativeOpen: offlineShort.nativeOpen, ok: offlineShort.verify?.ok, error: offlineShort.verify?.error }
  check('短批：离线上下文确实断网（localhost 不可达）', offlineShort.netBlocked)
  check('短批：断网浏览器打开下载文件并解码，时长 120s、次序 [200,240]',
    offlineShort.verify?.ok && offlineShort.durOk && offlineShort.seqOk,
    `audioDur=${offlineShort.verify?.audioDurationSec} seq=${JSON.stringify(offlineShort.verify?.freqSequence)} native=${JSON.stringify(offlineShort.nativeOpen)}`)

  const offlineSwap = await offlineVerify(browser, swapDl.dest, [200, 240, 280, 320, 360, 400, 440, 480], 480)
  report.scenarios.offlineSwap = { netBlocked: offlineSwap.netBlocked, seqOk: offlineSwap.seqOk, durOk: offlineSwap.durOk,
    freqSequence: offlineSwap.verify?.freqSequence, audioDuration: offlineSwap.verify?.audioDurationSec, nativeOpen: offlineSwap.nativeOpen, ok: offlineSwap.verify?.ok }
  check('换稿批：断网打开下载文件，480s 且八段顺序正确（R2 归属）',
    offlineSwap.verify?.ok && offlineSwap.durOk && offlineSwap.seqOk,
    `seq=${JSON.stringify(offlineSwap.verify?.freqSequence)} native=${JSON.stringify(offlineSwap.nativeOpen)}`)

  const offlineFull = await offlineVerify(browser, fullDl.dest, [200, 760, 280, 320, 360, 400, 440, 480], 480)
  report.scenarios.offlineFull = { netBlocked: offlineFull.netBlocked, seqOk: offlineFull.seqOk, durOk: offlineFull.durOk,
    freqSequence: offlineFull.verify?.freqSequence, audioDuration: offlineFull.verify?.audioDurationSec, nativeOpen: offlineFull.nativeOpen, ok: offlineFull.verify?.ok }
  check('整班 R3：断网打开下载文件，480s 且次序含第 2 段 760Hz 新稿',
    offlineFull.verify?.ok && offlineFull.durOk && offlineFull.seqOk,
    `seq=${JSON.stringify(offlineFull.verify?.freqSequence)} native=${JSON.stringify(offlineFull.nativeOpen)}`)

  // ———————————————— 批次归属总核对 + 服务端交叉核对 + 截图 ————————————————
  console.log('\n=== 批次归属与服务端请求交叉核对 ===')
  const allBatches = await page.evaluate(() => window.__handover.getSnapshot().batches.map((b) => ({
    id: b.id, status: b.status, version: b.version, kind: b.kind,
    n: b.items.length, files: b.items.map((i) => i.file),
    hasArtifact: !!b.artifact, downloadName: b.artifact?.fileName ?? null,
    href: b.artifact?.blobUrl ?? null,
  })))
  report.scenarios.allBatches = allBatches
  check('本会话共 4 个批次（短批/取消/换稿/重开整班）', allBatches.length === 4, allBatches.map((b) => `${b.id}:${b.status}:${b.version}:${b.n}段`).join(' | '))
  const byId = Object.fromEntries(allBatches.map((b) => [b.id, b]))
  check('B01 短批 done/R2/2 段且有成品', byId[shortId]?.status === 'done' && byId[shortId]?.version === 'R2' && byId[shortId]?.n === 2 && byId[shortId]?.hasArtifact)
  check('B02 取消 cancelled 且无成品', byId[cancelId]?.status === 'cancelled' && !byId[cancelId]?.hasArtifact)
  check('B03 换稿批 done/R2/8 段（补签发生在其制作中，归属旧稿）',
    byId[swapId]?.status === 'done' && byId[swapId]?.version === 'R2' && byId[swapId]?.n === 8 &&
    byId[swapId]?.files[1] === 'archive-1.wav')
  check('B04 重开整班 done/R3/8 段且第 2 段为替换新稿',
    byId[fullId]?.status === 'done' && byId[fullId]?.version === 'R3' && byId[fullId]?.n === 8 &&
    byId[fullId]?.files[1] === 'archive-replacement.wav')
  const hrefs = allBatches.filter((b) => b.href).map((b) => b.href)
  check('三个成品批次的 Blob 下载地址互不相同（成品各自归属）', new Set(hrefs).size === 3, `${hrefs.length} 个成品`)
  const anchorCount = await page.locator('[data-testid^="batch-download-"]').count()
  check('DOM 中下载锚点恰好 3 个（取消批无锚点）', anchorCount === 3, `anchors=${anchorCount}`)

  const serverLog = await (await fetch(BASE + '/__requests')).json()
  report.scenarios.serverLog = serverLog
  const wavReqs = serverLog.filter((e) => e.path.endsWith('.wav'))
  const known = /^\/samples\/(archive-[0-7]|archive-replacement)\.wav$/
  check('服务端仅出现交班 archive 样本请求（未拉取无关音频）', wavReqs.every((e) => known.test(e.path)),
    [...new Set(wavReqs.map((e) => e.path))].join(', '))
  const abortedArchive1 = serverLog.some((e) => e.aborted && e.path.endsWith('archive-1.wav'))
  check('取消场景在服务端留下 archive-1.wav 中止记录', abortedArchive1)
  const replacementDone = serverLog.filter((e) => e.finished && e.path.endsWith('archive-replacement.wav')).length
  check('R3 替换稿仅在重开整班批次中完整拉取 1 次（补签本身不取音）', replacementDone === 1, `replacement 完成 ${replacementDone} 次`)
  const archive0Done = serverLog.filter((e) => e.finished && e.path.endsWith('archive-0.wav')).length
  // 5 次服务端完整请求：短批 B01、短轮试听（首次解码入 bufferCache）、取消批 B02 首段、
  // 换稿批 B03、重开整班 B04。整班轮的名册试听复用短轮已缓存的 archive-0 AudioBuffer，
  // 不再发起网络请求（应用层解码缓存，属正常优化）。
  check('archive-0 完整请求 5 次（短批/短试听/取消批首段/换稿批/整班批；整班试听命中解码缓存）', archive0Done === 5, `实际 ${archive0Done} 次`)
  const archive1Done = serverLog.filter((e) => e.finished && e.path.endsWith('archive-1.wav')).length
  check('archive-1 完整请求 2 次（短批+换稿批），取消批那次中止', archive1Done === 2, `完整 ${archive1Done} 次`)
  for (let i = 2; i <= 7; i++) {
    const n = serverLog.filter((e) => e.finished && e.path.endsWith(`archive-${i}.wav`)).length
    check(`archive-${i} 由换稿批与 R3 整班各完整拉取一次（共 2）`, n === 2, `实际 ${n}`)
  }

  await page.screenshot({ path: join(RESULTS, 'batch-console-final.png'), fullPage: true })
  report.scenarios.screenshot = 'scripts/e2e/results/batch-console-final.png'

  // 帧预算只针对“制作开始→成品可下载”窗口；四个场景窗口已分别断言。
  // 全会话原始最大可能包含窗口外的整页截图/复听解码，仅作背景记录。
  const sessionFrameMax = await page.evaluate(() => {
    const g = window.__frameAudit.samples.map((x) => x.gap)
    return g.length ? +Math.max(...g).toFixed(1) : null
  })
  const budgetWindowMax = Math.max(
    report.measured.short.frames.maxGapMs,
    report.scenarios.cancel.frames.maxGapMs,
    report.scenarios.swap.frames.maxGapMs,
    report.measured.full.frames.maxGapMs,
  )
  report.measured.budgetWindowMaxGapMs = budgetWindowMax
  report.measured.sessionRafMaxGapMsOutsideWindows = sessionFrameMax
  console.log(`\n四个制作窗口 rAF 最大相邻间隔的最大值：${budgetWindowMax}ms（预算 ${FRAME_BUDGET_MS}）；全会话原始峰值（含窗口外截图/复听）：${sessionFrameMax}ms`)

  await browser.close()
} catch (err) {
  report.fatalError = String(err && err.stack || err)
  console.error('脚本异常：', report.fatalError)
  failures.push('脚本执行无异常')
} finally {
  mem.stop()
  if (heapTimer) clearInterval(heapTimer)
  try { await browser?.close() } catch {}
  server.kill()
  report.finishedAt = new Date().toISOString()
  report.failures = failures
  await writeFile(join(RESULTS, 'batch-report.json'), JSON.stringify(report, null, 2))
  console.log(`\n报告已写入 scripts/e2e/results/batch-report.json`)
  console.log(`下载文件目录：${DOWNLOADS}`)
  if (failures.length === 0) {
    console.log('\n=== 批次验收全部核对通过 ===')
    console.log('BATCH_ALL_DONE: true')
    process.exit(0)
  } else {
    console.log(`\n=== ${failures.length} 项未通过：${failures.join('；')} ===`)
    console.log('BATCH_ALL_DONE: false')
    process.exit(1)
  }
}
