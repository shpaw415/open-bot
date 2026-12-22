export const AMBIENT_VOLUME = 0.16
export const DUCKED_VOLUME = 0.055

// Blend once in decoded samples. A single looping source then stays gapless
// even when the browser throttles background tabs or the UI is busy.
export function blendLoop(buffer: AudioBuffer) {
  const overlap = Math.min(
    Math.floor(buffer.length / 2),
    Math.round(buffer.sampleRate * 0.25),
  )
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const data = buffer.getChannelData(channel)
    for (let i = 0; i < overlap; i++) {
      const theta = (i / overlap) * Math.PI * 0.5
      const tail = data.length - overlap + i
      data[tail] = data[tail] * Math.cos(theta) + data[i] * Math.sin(theta)
    }
  }
  return overlap / buffer.sampleRate
}

export class AmbientBed {
  private context?: AudioContext
  private music?: GainNode
  private loading?: Promise<void>
  private stopLine?: () => void
  private voiceVersion = 0
  private analyser?: AnalyserNode
  private samples = new Uint8Array(256)
  private disposed = false
  private speaking = false
  private muted = false

  constructor(private report: (speaking: boolean) => void) {}

  private audio() {
    if (this.disposed || !window.AudioContext) return
    this.context ??= new AudioContext()
    return this.context
  }

  private level(seconds: number) {
    const gain = this.music?.gain
    if (!gain || !this.context) return
    const now = this.context.currentTime
    const current = gain.value
    gain.cancelScheduledValues(now)
    gain.setValueAtTime(current, now)
    gain.linearRampToValueAtTime(
      this.muted ? 0 : this.speaking ? DUCKED_VOLUME : AMBIENT_VOLUME,
      now + seconds,
    )
  }

  // resume() must be invoked synchronously in the gesture. Some browsers
  // leave it pending until activation, so don't block decoding on it.
  start() {
    const ctx = this.audio()
    if (!ctx || this.muted) return
    if (ctx.state !== "running") void ctx.resume().catch(() => {})
    if (this.music || this.loading) return
    this.loading = fetch("/laya/ambient.mp3")
      .then((response) => response.arrayBuffer())
      .then((bytes) => ctx.decodeAudioData(bytes))
      .then((buffer) => {
        if (this.disposed) return
        const source = ctx.createBufferSource()
        source.buffer = buffer
        source.loopStart = blendLoop(buffer)
        source.loop = true
        this.music = ctx.createGain()
        this.music.gain.value = 0
        source.connect(this.music).connect(ctx.destination)
        source.start()
        this.level(1.2)
      })
      .catch(() => {})
      .finally(() => {
        this.loading = undefined
      })
  }

  setMuted(muted: boolean) {
    this.muted = muted
    if (!muted) this.start()
    this.level(0.22)
  }

  private talking(on: boolean) {
    this.speaking = on
    this.level(on ? 0.18 : 0.85)
    if (!this.disposed) this.report(on)
  }

  // The scene reads the analyser directly, without React renders per frame.
  energy() {
    if (!this.analyser) return this.speaking ? 0.32 : 0
    this.analyser.getByteTimeDomainData(this.samples)
    let sum = 0
    for (const s of this.samples) sum += (s - 128) ** 2
    return Math.min(1, Math.sqrt(sum / this.samples.length) / 15)
  }

  monitor(stream: MediaStream) {
    const ctx = this.audio()
    if (!ctx) return () => {}
    const input = ctx.createMediaStreamSource(stream)
    const meter = ctx.createAnalyser()
    meter.fftSize = 256
    input.connect(meter)
    this.analyser = meter
    return () => {
      input.disconnect()
      if (this.analyser === meter) this.analyser = undefined
    }
  }

  chime() {
    const ctx = this.context
    if (!ctx || this.muted || this.disposed) return
    for (const [i, hz] of [659.25, 987.77].entries()) {
      const t = ctx.currentTime + 0.12 * i
      const tone = ctx.createOscillator()
      const gain = ctx.createGain()
      tone.frequency.value = hz
      gain.gain
        .setValueAtTime(0, t)
        .linearRampToValueAtTime(0.025, t + 0.04)
        .exponentialRampToValueAtTime(0.0001, t + 1.3)
      tone.connect(gain).connect(ctx.destination)
      tone.start(t)
      tone.stop(t + 1.35)
    }
  }

  stopVoice() {
    this.voiceVersion++
    this.stopLine?.()
    this.stopLine = undefined
    if (this.speaking) this.talking(false)
  }

  play(
    audio: HTMLAudioElement,
    end: () => void,
    fail: () => void,
    tick?: (time: number) => void,
    onStop?: () => void,
  ) {
    this.stopVoice()
    if (this.disposed) return
    const ctx = this.audio()
    let node: MediaElementAudioSourceNode | undefined
    // A gesture can start media before Chrome finishes resuming Web Audio.
    // Attach the meter when the context is actually running; until then the
    // element plays natively so a blocked context can never silence speech.
    const attach = () => {
      if (!ctx || ctx.state !== "running" || node) return
      node = ctx.createMediaElementSource(audio)
      this.analyser = ctx.createAnalyser()
      this.analyser.fftSize = 256
      node.connect(this.analyser).connect(ctx.destination)
    }
    ctx?.addEventListener("statechange", attach)
    attach()
    const version = this.voiceVersion
    const finish = (callback: () => void) => {
      if (version !== this.voiceVersion) return
      this.stopVoice()
      callback()
    }
    this.stopLine = () => {
      ctx?.removeEventListener("statechange", attach)
      audio.onplaying =
        audio.ontimeupdate =
        audio.onended =
        audio.onerror =
          null
      audio.pause()
      onStop?.()
      node?.disconnect()
      this.analyser?.disconnect()
      this.analyser = undefined
      if (audio.src.startsWith("blob:")) URL.revokeObjectURL(audio.src)
    }
    audio.onplaying = () => this.talking(true)
    audio.ontimeupdate = () => tick?.(audio.currentTime)
    audio.onended = () => finish(end)
    audio.onerror = () => finish(fail)
    try {
      void audio.play()?.catch(() => finish(fail))
    } catch {
      finish(fail)
    }
  }

  async say(
    text: string,
    mode: "browser" | "laya" | "off",
    lang: string,
    fail: () => void,
  ) {
    this.stopVoice()
    if (mode === "off" || this.disposed) return
    const version = this.voiceVersion
    try {
      if (mode === "browser") {
        const speech = new SpeechSynthesisUtterance(text)
        speech.lang = lang === "fr" ? "fr-FR" : "en-US"
        speech.onstart = () => this.talking(true)
        speech.onend = () => this.stopVoice()
        speech.onerror = () => {
          this.stopVoice()
          fail()
        }
        this.stopLine = () => {
          speech.onstart = speech.onend = speech.onerror = null
          window.speechSynthesis?.cancel()
        }
        window.speechSynthesis.speak(speech)
        return
      }
      const request = new AbortController()
      this.stopLine = () => request.abort()
      const response = await fetch("/api/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(310_000)]),
      })
      if (!response.ok) throw new Error("tts")
      const blob = await response.blob()
      if (version === this.voiceVersion)
        this.play(new Audio(URL.createObjectURL(blob)), () => {}, fail)
    } catch {
      if (version === this.voiceVersion) {
        this.stopVoice()
        fail()
      }
    }
  }

  dispose() {
    this.disposed = true
    this.stopVoice()
    void this.context?.close().catch(() => {})
  }
}
