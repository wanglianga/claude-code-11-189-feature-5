// 零依赖样本生成器：重建校听台全部合成录音。
//
// A. 换乘广播新旧两版（每版两段 800ms，16kHz/16bit/mono）：
//    旧版 R1：260Hz（换乘方向段）+ 340Hz（入口段）
//    现行版 R2：440Hz（换乘方向段）+ 520Hz（入口段）
//
// B. 正式交班记录（八段各 60s，16kHz/16bit/mono，恒幅 0.5 正弦）：
//    archive-0..7 的声标频率依次为 200 / 240 / 280 / 320 / 360 / 400 / 440 / 480 Hz，
//    频率即段序机读编码；八段拼接后总时长 480s。
//    archive-replacement 为第 2 段的“同名未签新稿”（R3 更正稿，760Hz），
//    补签前不得进入任何批次，补签后只影响之后新建的批次。
//
// 规格与本题复现附件 /task-input/fixture.zip 中的样本一致，可重复生成。
import { writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(here, '..', 'public', 'samples')

const SAMPLE_RATE = 16000

function encodeWavPcm16(samples, sampleRate = SAMPLE_RATE) {
  const dataBytes = samples.length * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16) // PCM fmt chunk size
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28) // byte rate
  buf.writeUInt16LE(2, 32) // block align
  buf.writeUInt16LE(16, 34) // bits per sample
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i]))), 44 + i * 2)
  }
  return buf
}

function sineSamples(freqHz, durationS, peak) {
  const n = Math.round(SAMPLE_RATE * durationS)
  const out = new Array(n)
  for (let i = 0; i < n; i++) out[i] = peak * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE)
  return out
}

async function writeWav(name, samples) {
  const wav = encodeWavPcm16(samples)
  await writeFile(join(OUT_DIR, name), wav)
  console.log(`${name}  ${wav.length}B  ${(samples.length / SAMPLE_RATE).toFixed(2)}s`)
  return wav
}

await mkdir(OUT_DIR, { recursive: true })

// —— A. 换乘广播 R1 / R2 ——
const SHORT_DURATION_S = 0.8
const SHORT_PEAK = 22937 // 与既有样本相同的 16bit 振幅
const VERSIONS = [
  { id: 'R1', label: '旧版', markers: [260, 340] },
  { id: 'R2', label: '现行版', markers: [440, 520] },
]

const manifest = {
  scriptName: '换乘方向与东口入口',
  title: '换乘广播（新旧两版共用同一稿名）',
  segmentMs: 800,
  sampleRate: SAMPLE_RATE,
  segments: [
    { index: 1, role: '换乘方向', text: '请从东侧通道换乘。' },
    { index: 2, role: '入口', text: '请使用东口进站。' },
  ],
  versions: [],
}

for (const v of VERSIONS) {
  const files = []
  for (let seg = 0; seg < 2; seg++) {
    const suffix = seg === 0 ? 'a' : 'b'
    const name = `${v.id}-${suffix}.wav`
    await writeWav(name, sineSamples(v.markers[seg], SHORT_DURATION_S, SHORT_PEAK))
    files.push(name)
  }
  manifest.versions.push({ id: v.id, label: v.label, files, markerHz: v.markers })
}
await writeFile(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2))
console.log('manifest.json 已写出')

// —— B. 正式交班记录：八段一分钟录音 + 同名未签新稿 ——
const HANDOVER_SEGMENT_S = 60
const HANDOVER_PEAK = 16384 // 0.5 振幅，与复现附件 archive 样本一致
const SEGMENT_TITLES = [
  '交班开场与本班概况',
  '换乘方向播报（第 2 段）',
  '站台秩序与换乘提示',
  '东侧通道使用说明',
  '西口出站与安检提示',
  '末班车时刻复核',
  '设备与应急联络交接',
  '交班结束语与签认',
]

const handoverSegments = []
for (let i = 0; i < 8; i++) {
  const markerHz = 200 + i * 40 // 200..480，频率编码段序
  const file = `archive-${i}.wav`
  await writeWav(file, sineSamples(markerHz, HANDOVER_SEGMENT_S, HANDOVER_PEAK))
  handoverSegments.push({
    order: i + 1,
    id: `archive-${i}`,
    file,
    title: SEGMENT_TITLES[i],
    version: 'R2', // 正式交班记录的签认版号
    durationSec: HANDOVER_SEGMENT_S,
    markerHz,
  })
}

// 同名未签更正稿：更正第 2 段，声标 760Hz（区别于正式第 2 段的 240Hz），版号 R3
const replacement = {
  id: 'archive-replacement',
  file: 'archive-replacement.wav',
  targetOrder: 2,
  title: '第 2 段更正稿（与正式记录第 2 段同稿名）',
  version: 'R3',
  durationSec: HANDOVER_SEGMENT_S,
  markerHz: 760,
  note: '值班期间更正的同名新稿；未经补签不得进入批次，补签后只影响新批次',
}
await writeWav(replacement.file, sineSamples(replacement.markerHz, HANDOVER_SEGMENT_S, HANDOVER_PEAK))

const handoverManifest = {
  shift: '车站广播交班记录',
  recordName: '正式交班广播（八段各一分钟）',
  segmentSeconds: HANDOVER_SEGMENT_S,
  totalSeconds: HANDOVER_SEGMENT_S * 8,
  sampleRate: SAMPLE_RATE,
  channels: 1,
  bitsPerSample: 16,
  formalVersion: 'R2',
  segments: handoverSegments,
  pendingDraft: replacement,
}
await writeFile(join(OUT_DIR, 'handover.json'), JSON.stringify(handoverManifest, null, 2))
console.log('handover.json 已写出（8 段正式记录 + 1 条同名未签新稿）')
