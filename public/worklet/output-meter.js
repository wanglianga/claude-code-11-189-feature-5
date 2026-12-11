// 输出监测 worklet：旁路不改动信号，每 25ms 上报一帧
// { frame（AudioContext 帧序号）, power（均方功率）, hz（平均过零周期估算主频） }。
// 主频用相邻上行过零之间的平均周期换算：起声/停止那一帧只含部分纯音时，
// 简单过零计数会被窗内静音稀释而低估频率，平均周期法不受填充比例影响。
class OutputMeter extends AudioWorkletProcessor {
  constructor() {
    super()
    this.accFrames = 0
    this.power = 0
    this.periodSum = 0
    this.crossings = 0
    this.lastCross = -1
    this.previous = 0
  }

  process(inputs, outputs) {
    const signal = inputs[0]?.[0]
    if (signal) {
      for (let i = 0; i < signal.length; i++) {
        const sample = signal[i]
        this.power += sample * sample
        if (this.previous <= 0 && sample > 0) {
          if (this.lastCross >= 0) {
            this.periodSum += this.accFrames + i - this.lastCross
            this.crossings++
          }
          this.lastCross = this.accFrames + i
        }
        this.previous = sample
      }
      outputs[0][0].set(signal)
    }
    this.accFrames += outputs[0][0].length
    if (this.accFrames >= Math.floor(sampleRate / 40)) {
      const hz = this.crossings > 0 ? sampleRate / (this.periodSum / this.crossings) : 0
      this.port.postMessage({
        frame: currentFrame,
        // 该窗在 AudioContext 时钟上的结束时刻（秒），供按音频时钟做精确判定
        audioEndSec: currentFrame / sampleRate,
        power: this.power / this.accFrames,
        hz,
      })
      this.accFrames = 0
      this.power = 0
      this.periodSum = 0
      this.crossings = 0
      this.lastCross = -1
    }
    return true
  }
}
registerProcessor('output-meter', OutputMeter)
