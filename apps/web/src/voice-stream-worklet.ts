// Web Audio downmixes to mono. The realtime companion keeps 20 ms buffers.
export const voiceWorklet = `
class VoicePCM extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.frameBytes = 2 * (options?.processorOptions?.frameSamples ?? 480)
    this.frame = new DataView(new ArrayBuffer(this.frameBytes))
    this.used = 0
    this.weight = 0
    this.sum = 0
    this.finished = false
    this.port.onmessage = ({ data }) => {
      if (data !== 'flush' || this.finished) return
      this.finished = true
      if (this.weight) this.write(this.sum / this.weight)
      if (this.used) this.emit(this.frame.buffer.slice(0, this.used))
      this.port.postMessage('flushed')
    }
  }

  emit(buffer) {
    this.port.postMessage(buffer, [buffer])
  }

  write(value) {
      const sample = Math.max(-1, Math.min(1, value))
      this.frame.setInt16(this.used, Math.round(sample * (sample < 0 ? 32768 : 32767)), true)
      this.used += 2
      if (this.used === this.frame.byteLength) {
        this.emit(this.frame.buffer)
        this.frame = new DataView(new ArrayBuffer(this.frameBytes))
        this.used = 0
      }
  }

  process(inputs) {
    if (this.finished) return false
    const mono = inputs[0][0]
    if (!mono) return true
    // Average each output interval, splitting boundary samples by overlap.
    // Integer ticks preserve fractional phase across render quanta at 44.1 kHz.
    for (let i = 0; i < mono.length; i++) {
      let left = 24000
      while (left > 0) {
        const take = Math.min(left, sampleRate - this.weight)
        this.sum += mono[i] * take
        this.weight += take
        left -= take
        if (this.weight === sampleRate) {
          this.write(this.sum / sampleRate)
          this.weight = this.sum = 0
        }
      }
    }
    return true
  }
}
registerProcessor('voice-pcm', VoicePCM)
`
