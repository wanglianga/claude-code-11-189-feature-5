// 两轮冷开校听自动化（Playwright + 本机 Chromium 1255）。
// 轮 1：全新页面点开现行版 R2，完整听完两段后签认，核对起声、接缝、签认时点。
// 轮 2：新页面先点旧版 R1，250ms 后改点现行版 R2，听到 R2 第一段后停止；
//       记录旧版换版前是否响起、换版后起声等待、已传未播的旧版字节，
//       并核对换版后无旧声、停止后无补播、签认不开放，轮 1 签认仍可回查。
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..', '..')
const BASE = 'http://127.0.0.1:8765'
const LIMITS = { onsetMs: 1200, seamMs: 90, audioBudgetBytes: 96 * 1024 }

const failures = []
function check(name, ok, detail = '') {
  if (ok) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`)
  else {
    failures.push(name)
    console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitForText(page, testid, text, timeout = 8000) {
  await page.waitForFunction(
    (id) => document.querySelector(`[data-testid="${id}"]`)?.textContent?.trim(),
    testid,
    { timeout },
  )
  await page.waitForFunction(
    ([id, t]) => document.querySelector(`[data-testid="${id}"]`)?.textContent?.trim() === t,
    [testid, text],
    { timeout },
  )
}

async function startServer() {
  const child = spawn(process.execPath, [join(ROOT, 'server', 'throttle-server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, PORT: '8765', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(BASE + '/__requests')
      if (r.ok) return child
    } catch {}
    await sleep(100)
  }
  throw new Error('静态服务器启动失败')
}

const report = { startedAt: new Date().toISOString(), limits: LIMITS, round1: null, round2: null, crossChecks: null }

const server = await startServer()
try {
  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext()

  // ————————————————— 轮 1：现行版完整校听 + 签认 —————————————————
  console.log('\n=== 轮 1：现行版 R2 冷开完整校听 ===')
  const page1 = await context.newPage()
  await page1.goto(BASE + '/', { waitUntil: 'networkidle' })

  const beforePlay = await (await fetch(BASE + '/__requests')).json()
  check('打开页面未拉取任何音频', beforePlay.every((e) => !e.path.endsWith('.wav')), `${beforePlay.length} 条请求均非 wav`)

  check('读稿前试听按钮禁用', await page1.locator('[data-testid="play-R2"]').isDisabled())
  await page1.check('#read-ack')
  check('读稿后试听按钮可用', await page1.locator('[data-testid="play-R2"]').isEnabled())
  check('未听完时签认禁用', await page1.locator('[data-testid="sign"]').isDisabled())

  await page1.evaluate(() => {
    window.__t = { click: performance.now() }
  })
  await page1.click('[data-testid="play-R2"]')
  // 给播放状态一个渲染瞬间，确认播放途中签认仍禁用
  await sleep(120)
  check('试听途中签认仍禁用', await page1.locator('[data-testid="sign"]').isDisabled())

  await waitForText(page1, 'state', '两段已听完', 10000)
  // 计量在最后一个监测窗到达后完成（约 150ms），以签认开放为就绪信号
  await page1.waitForFunction(() => !document.querySelector('[data-testid="sign"]').disabled, null, { timeout: 5000 })
  const r1 = await page1.evaluate(() => {
    const eng = window.__audition
    const snap = eng.getSnapshot()
    const clickAt = window.__t.click
    const finishedEvent = snap.events.find((e) => e.kind === 'finished')
    const text = (id) => document.querySelector(`[data-testid="${id}"]`).textContent.trim()
    return {
      state: text('state'),
      activeVersion: text('active-version'),
      onsetMs: snap.onsetMs,
      seamGapMs: snap.seamGapMs,
      finishElapsedMs: finishedEvent ? finishedEvent.at - clickAt : null,
      audioBytes: snap.traces.filter((t) => t.url.endsWith('.wav')).reduce((s, t) => s + t.bytesReceived, 0),
      traces: snap.traces.map((t) => ({
        file: t.url.replace('./samples/', ''),
        ttfbMs: Math.round(t.ttfbMs ?? -1),
        bytes: t.bytesReceived,
        completed: t.completed,
        aborted: t.aborted,
      })),
      meterBands: [...new Set(eng.getMeter().map((f) => f.band))],
    }
  })
  report.round1 = r1
  console.log('  实测：', JSON.stringify(r1, null, 2).replace(/\n/g, '\n  '))

  check('实际起声 ≤ 1200ms', r1.onsetMs !== null && r1.onsetMs <= LIMITS.onsetMs, `${r1.onsetMs?.toFixed(1)} ms`)
  check('接缝新增静音 ≤ 90ms', r1.seamGapMs !== null && r1.seamGapMs <= LIMITS.seamMs, `${r1.seamGapMs} ms`)
  check('首次听完音频响应体 ≤ 96 KiB', r1.audioBytes <= LIMITS.audioBudgetBytes, `${r1.audioBytes} / ${LIMITS.audioBudgetBytes} B`)
  check('播出声标无旧版 R1 串入（只允许 R2/静音/接缝混合帧）', !r1.meterBands.includes('R1'), r1.meterBands.join(','))
  check('两段均完整下载', r1.traces.length === 2 && r1.traces.every((t) => t.completed && t.bytes === 25644))
  check('听完后签认开放', await page1.locator('[data-testid="sign"]').isEnabled())
  check('可签认时点在两段自然播完之后', r1.finishElapsedMs !== null && r1.finishElapsedMs > 1500, `${r1.finishElapsedMs?.toFixed(0)} ms`)

  await page1.click('[data-testid="sign"]')
  await page1.waitForFunction(() => document.querySelectorAll('[data-testid="signatures"] li').length === 1)
  const signedText = await page1.locator('[data-testid="signatures"] li').first().textContent()
  check('签认记录写入 R2', signedText.includes('R2'), signedText.replace(/\s+/g, ' ').trim())

  // ————————————————— 轮 2：旧版 → 250ms 换现行版 → 听第一段后停止 —————————————————
  console.log('\n=== 轮 2：R1 起听 250ms 后换 R2，听第一段后停止 ===')
  const page2 = await context.newPage()
  await page2.goto(BASE + '/', { waitUntil: 'networkidle' })
  await page2.check('#read-ack')

  await page2.evaluate(() => {
    window.__t = { r1Click: performance.now() }
  })
  await page2.click('[data-testid="play-R1"]')
  await sleep(250)
  await page2.evaluate(() => {
    window.__t.switch = performance.now()
  })
  await page2.click('[data-testid="play-R2"]')

  // 等到现行版第一段实际响起
  await page2.waitForFunction(() => window.__audition.getMeter().some((f) => f.band === 'R2'), null, { timeout: 8000 })
  await page2.evaluate(() => {
    window.__t.r2Heard = performance.now()
    window.__t.stop = performance.now()
  })
  await page2.click('[data-testid="stop"]')
  await sleep(700) // 长于任一段剩余时长，足以暴露补播

  const r2 = await page2.evaluate(() => {
    const eng = window.__audition
    const t = window.__t
    const snap = eng.getSnapshot()
    const oldAudible = eng.oldVersionAudibleBeforeSwitch(t.r1Click, t.switch)
    const onsetAfterSwitch = eng.onsetAfterClick(t.switch, 'R2')
    const unplayed = eng.unplayedOldBytes(t.r1Click, t.switch)
    // 严格判定按 AudioContext 音频时钟：只有窗起点晚于动作时刻的完整输出窗才算动作后渲染，
    // 排除动作瞬间在途的 25ms 窗（消息在 performance 时钟下延迟到达造成的假象）。
    const r1After = eng.oldVersionAfterSwitch()
    const afterStop = eng.audibleAfterStopByAudioClock()
    const r1AfterRaw = eng.getMeter().filter((f) => f.at >= t.switch && f.band === 'R1').length
    const afterStopRaw = eng.audibleAfter(t.stop).length
    const signAttempt = eng.sign() // 停止后尝试签认，应被引擎拒绝
    return {
      oldAudibleBeforeSwitch: oldAudible,
      r2OnsetAfterSwitchMs: onsetAfterSwitch,
      unplayedOld: unplayed,
      r1FramesAfterSwitchRaw: r1AfterRaw,
      r1FramesAfterSwitch: r1After.length,
      audibleFramesAfterStopRaw: afterStopRaw,
      audibleFramesAfterStop: afterStop.length,
      switchAudioClock: snap.switchAudioClock,
      stopAudioClock: snap.stopAudioClock,
      signRejected: signAttempt === false,
      state: document.querySelector('[data-testid="state"]').textContent.trim(),
      signDisabled: document.querySelector('[data-testid="sign"]').disabled,
      traces: snap.traces.map((x) => ({
        file: x.url.replace('./samples/', ''),
        bytes: x.bytesReceived,
        completed: x.completed,
        aborted: x.aborted,
      })),
      signaturesStillVisible: [...document.querySelectorAll('[data-testid="signatures"] li')].map((li) => li.textContent.replace(/\s+/g, ' ').trim()),
    }
  })
  report.round2 = r2
  console.log('  实测：', JSON.stringify(r2, null, 2).replace(/\n/g, '\n  '))

  check('旧版在换版前实际响起', r2.oldAudibleBeforeSwitch === true)
  check('换版后正确（R2）起声等待 ≤ 1200ms', r2.r2OnsetAfterSwitchMs !== null && r2.r2OnsetAfterSwitchMs <= LIMITS.onsetMs, `${r2.r2OnsetAfterSwitchMs?.toFixed(1)} ms`)
  check('换版后不再响起旧版（音频时钟严格判定 R1 完整窗=0）', r2.r1FramesAfterSwitch === 0, `performance 原始 ${r2.r1FramesAfterSwitchRaw} 帧 / 音频时钟 ${r2.r1FramesAfterSwitch} 帧`)
  check('停止后无补播（音频时钟严格判定有声完整窗=0）', r2.audibleFramesAfterStop === 0, `performance 原始 ${r2.audibleFramesAfterStopRaw} 帧 / 音频时钟 ${r2.audibleFramesAfterStop} 帧`)
  check('停止后签认不开放（按钮禁用且引擎拒绝）', r2.signDisabled && r2.signRejected)
  check('轮 1 签认仍可回查', r2.signaturesStillVisible.length === 1 && r2.signaturesStillVisible[0].includes('R2'))
  // 4Mbps 下单段 25644B 约 51ms 即可传完：R1-a 可能已完整入库但只播了一小段，
  // R1-b 的 TTFB 为 450ms，250ms 换版时必然尚未取得——旧版整组两段不会被完整取得
  const r1Traces = r2.traces.filter((t) => t.file.startsWith('R1'))
  check('旧版第二段（R1-b）未整段取得', r1Traces.filter((t) => t.file === 'R1-b.wav').every((t) => !t.completed))
  const r1PairBytes = r1Traces.reduce((s, t) => s + t.bytes, 0)
  check('旧版整组字节小于两段全长 51288B', r1PairBytes < 51288, `${r1PairBytes}B`)
  check('已传未播旧版字节已计量且 > 0', r2.unplayedOld.unplayed > 0, `收 ${r2.unplayedOld.received}B / 播 ${r2.unplayedOld.played}B / 未播 ${r2.unplayedOld.unplayed}B`)

  // ————————————————— 服务端请求日志交叉核对 —————————————————
  const serverLog = await (await fetch(BASE + '/__requests')).json()
  report.crossChecks = { serverLog }
  const full = serverLog.filter((e) => e.finished)
  const aborted = serverLog.filter((e) => e.aborted)
  // 物理时序：单段 25644B 在 4Mbps 下约 51ms 传完。
  // 轮 1：R2-a、R2-b 完整；轮 2：R1-a 在 250ms 换版前已传完（仅播 ~70ms），
  // R1-b（450ms TTFB）零字节中止，R2-a 完整，R2-b 在停止时零字节中止。
  check(
    '现行版第一段两轮冷开各完整拉取一次（no-store 生效）',
    full.filter((e) => e.path.endsWith('R2-a.wav')).length === 2,
    full.map((e) => `${e.path}:${e.bytesSent}`).join(', '),
  )
  check(
    '现行版第二段仅在轮 1 完整取得，轮 2 停止时零字节中止',
    full.filter((e) => e.path.endsWith('R2-b.wav')).length === 1 &&
      aborted.some((e) => e.path.endsWith('R2-b.wav') && e.bytesSent === 0),
  )
  check(
    '服务端不存在四个样本之外的 wav 请求（未点开的播报不会被取得）',
    serverLog.every((e) => ['R1-a.wav', 'R1-b.wav', 'R2-a.wav', 'R2-b.wav'].some((f) => e.path.endsWith(f))),
  )
  check(
    '旧版第二段请求在服务端被中断且零正文送达',
    aborted.some((e) => e.path.endsWith('R1-b.wav') && e.bytesSent === 0),
    aborted.map((e) => `${e.path}:${e.bytesSent}B`).join(', '),
  )
  const r1ServerBytes = serverLog.filter((e) => e.path.includes('R1-')).reduce((s, e) => s + e.bytesSent, 0)
  check(
    '服务端送达字节与浏览器计量一致',
    r1ServerBytes === r1PairBytes,
    `server=${r1ServerBytes}B browser=${r1PairBytes}B`,
  )

  // ——— 听错版不得签认：轮 2 页面完整听完现行版，只开放 R2 签认（放在服务端计数核对之后）———
  await page2.click('[data-testid="play-R2"]')
  await page2.waitForFunction(() => window.__audition.getSnapshot().state === 'finished', null, { timeout: 8000 })
  await page2.waitForFunction(() => window.__audition.getSnapshot().signableVersion !== null, null, { timeout: 5000 })
  const wrongVersion = await page2.evaluate(() => {
    const snap = window.__audition.getSnapshot()
    return { signable: snap.signableVersion, finished: snap.finishedVersion }
  })
  check('听错版不可签认：完整听完 R2 后仅开放 R2 签认', wrongVersion.signable === 'R2' && wrongVersion.finished === 'R2', JSON.stringify(wrongVersion))
  await page2.click('[data-testid="sign"]')
  const sigVersions = await page2.evaluate(() =>
    [...document.querySelectorAll('[data-testid="signatures"] li strong')].map((el) => el.textContent),
  )
  check('全部签认记录均为 R2，无 R1 混入', sigVersions.length === 2 && sigVersions.every((v) => v === 'R2'), sigVersions.join(','))

  await browser.close()
} finally {
  server.kill()
}

const outDir = join(ROOT, 'scripts', 'e2e', 'results')
await mkdir(outDir, { recursive: true })
await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2))

console.log('\n=== 结论 ===')
if (failures.length === 0) {
  console.log('全部核对通过')
  console.log('ALL_DONE_MARKER: true')
  process.exit(0)
} else {
  console.log(`存在 ${failures.length} 项未通过：${failures.join('；')}`)
  process.exit(1)
}
