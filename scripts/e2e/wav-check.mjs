// 下载成品 WAV 的离线字节级核对（不依赖浏览器/网络）：
// 解析 RIFF/WAVE 头，按每 60s 一段在段中窗做 Goertzel 候选声标功率识别，
// 核对总时长、段序频率（200+40i）、R3 替换声标 760Hz 与旧稿 240Hz 归属。
import { readFile } from 'node:fs/promises'

export const ORDER_FREQS = [200, 240, 280, 320, 360, 400, 440, 480]
export const REPLACEMENT_FREQ = 760
export const SLOT_SECONDS = 60
// 去重：ORDER_FREQS 已含 440，候选表不能重复（否则并列最大功率会误判不置信）
const CANDIDATES = [...new Set([...ORDER_FREQS, REPLACEMENT_FREQ, 260, 340, 520, 620, 700])]

function ascii(buf, at, len) {
  return buf.toString('ascii', at, at + len)
}

// Goertzel 归一化功率：对长度 N 的窗，输出与振幅平方同量级的相对功率
function goertzelPower(samples, sr, freq) {
  const n = samples.length
  const k = Math.round((n * freq) / sr)
  const w = (2 * Math.PI * k) / n
  const coeff = 2 * Math.cos(w)
  let s1 = 0
  let s2 = 0
  for (let i = 0; i < n; i++) {
    const v = samples[i]
    const s0 = v + coeff * s1 - s2
    s2 = s1
    s1 = s0
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2
  return power / (n * n)
}

export async function analyzeWavFile(path) {
  const buf = await readFile(path)
  if (ascii(buf, 0, 4) !== 'RIFF' || ascii(buf, 8, 4) !== 'WAVE') {
    throw new Error(`${path} 不是 RIFF/WAVE`)
  }
  let offset = 12
  let sampleRate = 0
  let channels = 0
  let bits = 0
  let dataOffset = -1
  let dataLength = 0
  while (offset + 8 <= buf.length) {
    const id = ascii(buf, offset, 4)
    const size = buf.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      const format = buf.readUInt16LE(body)
      channels = buf.readUInt16LE(body + 2)
      sampleRate = buf.readUInt32LE(body + 4)
      bits = buf.readUInt16LE(body + 14)
      if (format !== 1) throw new Error(`仅支持 PCM，format=${format}`)
    } else if (id === 'data') {
      dataOffset = body
      dataLength = size
      break
    }
    offset = body + size + (size & 1)
  }
  if (dataOffset < 0) throw new Error('缺少 data 块')
  const totalSamples = Math.floor(Math.min(dataLength, buf.length - dataOffset) / 2) / channels
  const durationSec = totalSamples / sampleRate
  const bytesPerSample = bits / 8

  // 读取某时间区间的 mono Float 样本（本工程均为 mono；多声道时取第一声道）
  const readMonoWindow = (startSec, winSec) => {
    const startSample = Math.round(startSec * sampleRate)
    const n = Math.round(winSec * sampleRate)
    const out = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const frame = startSample + i
      if (frame >= totalSamples) break
      const bytePos = dataOffset + frame * channels * bytesPerSample
      out[i] = buf.readInt16LE(bytePos) / 32768
      if (channels > 1) {
        // 多声道兜底：累加其余声道
        for (let c = 1; c < channels; c++) out[i] += buf.readInt16LE(bytePos + c * 2) / 32768 / channels
      }
    }
    return out
  }

  const slotCount = Math.round(durationSec / SLOT_SECONDS)
  const slots = []
  // 段中 4 秒窗做识别（恒幅纯音，窗内频率稳定）
  const WIN_SEC = 4
  for (let s = 0; s < slotCount; s++) {
    const center = s * SLOT_SECONDS + SLOT_SECONDS / 2
    const win = readMonoWindow(center - WIN_SEC / 2, WIN_SEC)
    let rms = 0
    for (const v of win) rms += v * v
    rms = Math.sqrt(rms / win.length)
    const powers = CANDIDATES.map((f) => ({ freq: f, power: goertzelPower(win, sampleRate, f) }))
    powers.sort((a, b) => b.power - a.power)
    const top = powers[0]
    const second = powers[1]
    slots.push({
      slot: s + 1,
      startSec: s * SLOT_SECONDS,
      rms: Number(rms.toFixed(4)),
      dominantHz: top.freq,
      power: Number(top.power.toFixed(6)),
      secondHz: second.freq,
      secondPower: Number(second.power.toFixed(6)),
      confident: top.power > 0.01 && top.power > second.power * 3,
    })
  }

  const freqSequence = slots.map((s) => s.dominantHz)

  return {
    path,
    sizeBytes: buf.length,
    sampleRate,
    channels,
    bitsPerSample: bits,
    totalSamples,
    durationSec: Number(durationSec.toFixed(3)),
    slotCount,
    slots,
    freqSequence,
    // 每段对关键候选的功率，供归属断言
    slotPower: slots.map((s, i) => {
      const center = i * SLOT_SECONDS + SLOT_SECONDS / 2
      const win = readMonoWindow(center - WIN_SEC / 2, WIN_SEC)
      return {
        slot: i + 1,
        orderFreq: ORDER_FREQS[i] ?? null,
        pOrder: Number(goertzelPower(win, sampleRate, ORDER_FREQS[i] ?? 0).toFixed(6)),
        p240: Number(goertzelPower(win, sampleRate, 240).toFixed(6)),
        p760: Number(goertzelPower(win, sampleRate, REPLACEMENT_FREQ).toFixed(6)),
      }
    }),
  }
}

// 断言整班 R2 正式批次：八段顺序声标 200..480，且任意段都没有 760 新稿能量
export function verifyFormalR2(analysis) {
  const problems = []
  if (Math.abs(analysis.durationSec - 480) > 0.05) problems.push(`总时长 ${analysis.durationSec} ≠ 480s`)
  if (analysis.slotCount !== 8) problems.push(`段数 ${analysis.slotCount} ≠ 8`)
  analysis.slots.forEach((s, i) => {
    if (s.dominantHz !== ORDER_FREQS[i]) problems.push(`第${i + 1}段主频 ${s.dominantHz} ≠ ${ORDER_FREQS[i]}`)
    if (!s.confident) problems.push(`第${i + 1}段声标识别不置信`)
  })
  const p760Max = Math.max(...analysis.slotPower.map((p) => p.p760))
  if (p760Max > 0.01) problems.push(`R2 批次检出 760Hz 新稿能量 p=${p760Max}`)
  return problems
}

// 断言补签后 R3 整班批次：第 2 段为 760Hz 替换稿，其余七段保持 200..480 顺序
export function verifyResignedR3(analysis) {
  const problems = []
  if (Math.abs(analysis.durationSec - 480) > 0.05) problems.push(`总时长 ${analysis.durationSec} ≠ 480s`)
  const expected = [200, 760, 280, 320, 360, 400, 440, 480]
  analysis.slots.forEach((s, i) => {
    if (s.dominantHz !== expected[i]) problems.push(`第${i + 1}段主频 ${s.dominantHz} ≠ ${expected[i]}`)
    if (!s.confident) problems.push(`第${i + 1}段声标识别不置信`)
  })
  const slot2 = analysis.slotPower[1]
  if (!(slot2.p760 > 0.01 && slot2.p760 > slot2.p240 * 3)) {
    problems.push(`第2段应为 760Hz 新稿（p760=${slot2.p760}, p240=${slot2.p240}）`)
  }
  return problems
}

// 断言短批（前两段 R2）：120s，[200,240]
export function verifyShortR2(analysis) {
  const problems = []
  if (Math.abs(analysis.durationSec - 120) > 0.05) problems.push(`短批总时长 ${analysis.durationSec} ≠ 120s`)
  if (analysis.slotCount !== 2) problems.push(`短批段数 ${analysis.slotCount} ≠ 2`)
  const expected = [200, 240]
  analysis.slots.forEach((s, i) => {
    if (s.dominantHz !== expected[i]) problems.push(`短批第${i + 1}段主频 ${s.dominantHz} ≠ ${expected[i]}`)
    if (!s.confident) problems.push(`短批第${i + 1}段声标识别不置信`)
  })
  const p760Max = Math.max(...analysis.slotPower.map((p) => p.p760))
  if (p760Max > 0.01) problems.push(`短批检出 760Hz 新稿`)
  return problems
}
