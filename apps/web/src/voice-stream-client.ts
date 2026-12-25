import { voiceWorklet } from './voice-stream-worklet'

const MIN_HOLD_MS = 700
const SAMPLE_RATE = 24_000
// Each WebSocket frame triggers a fresh approval check on the host. Batch at
// the source so we also avoid extra transfers and allocations in the browser.
const FRAME_MS = 100
// Allow discovery and transport overhead beyond the server's 10s/15s limits.
const SETUP_MS = 13_000
const FINAL_MS = 18_000
const MAX_BYTES = SAMPLE_RATE * 2 * SETUP_MS / 1000
const CAPTURE_SLACK_MS = 100 // scheduling and audio clock jitter

export function startVoiceStream(
  stream: MediaStream,
  onPartial: (text: string) => void,
  approval?: string,
): { finish(): Promise<string | null>; cancel(): void } {
  const started = performance.now()
  const earliestSend = started + MIN_HOLD_MS
  const controller = new AbortController()
  let resolve!: (text: string | null) => void
  const result = new Promise<string | null>((done) => { resolve = done })
  let context: AudioContext | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let node: AudioWorkletNode | undefined
  let moduleUrl: string | undefined
  let socket: WebSocket | undefined
  let ready = false
  let sentAudio = false
  let phase: 'holding' | 'flushing' | 'flushed' | 'waiting' | 'closed' = 'holding'
  const pending: ArrayBuffer[] = []
  let bytes = 0
  let samples = 0
  let heldMs = 0
  const setupTimer = setTimeout(cancel, SETUP_MS)
  const holdTimer = setTimeout(drain, MIN_HOLD_MS)
  let finishTimer: ReturnType<typeof setTimeout> | undefined

  function stopCapture() {
    source?.disconnect()
    node?.port.close()
    if (moduleUrl) URL.revokeObjectURL(moduleUrl)
    moduleUrl = undefined
    void context?.close().catch(() => {})
    context = undefined
    source = undefined
    node = undefined
  }

  function settle(text: string | null) {
    if (phase === 'closed') return
    phase = 'closed'
    resolve(text)
    clearTimeout(setupTimer)
    clearTimeout(holdTimer)
    clearTimeout(finishTimer)
    pending.length = 0
    controller.abort()
    stopCapture()
    socket?.close()
  }

  function cancel() {
    settle(null)
  }

  function drain() {
    if (!ready || !socket || phase === 'closed' || phase === 'waiting') return
    if (performance.now() < earliestSend) return
    try {
      if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount + bytes > MAX_BYTES) return cancel()
      for (const frame of pending) socket.send(frame)
      if (bytes) {
        sentAudio = true
        clearTimeout(setupTimer)
        pending.length = 0
        bytes = 0
      }
      if (phase === 'flushed') {
        if (!sentAudio) return cancel()
        phase = 'waiting'
        socket.send('finish')
        finishTimer = setTimeout(cancel, FINAL_MS)
      }
    } catch {
      cancel()
    }
  }

  async function capture() {
    // Firefox requires a MediaStream source and context at the same rate.
    context = new AudioContext()
    if (!context.audioWorklet) return cancel()
    source = context.createMediaStreamSource(stream)
    moduleUrl = URL.createObjectURL(new Blob([voiceWorklet], { type: 'text/javascript' }))
    if (context.state === 'suspended') void context.resume().catch(cancel)
    await context.audioWorklet.addModule(moduleUrl)
    if (phase === 'closed') return
    if (performance.now() - started > CAPTURE_SLACK_MS) return cancel()
    node = new AudioWorkletNode(context, 'voice-pcm', {
      channelCount: 1, channelCountMode: 'explicit', numberOfOutputs: 0,
      processorOptions: { frameSamples: SAMPLE_RATE * FRAME_MS / 1000 },
    })
    node.onprocessorerror = cancel
    node.port.onmessageerror = cancel
    node.port.onmessage = ({ data }) => {
      if (phase !== 'holding' && phase !== 'flushing') return
      if (data === 'flushed' && phase === 'flushing') {
        clearTimeout(finishTimer)
        // Count all PCM, including frames already sent. A suspended graph or
        // late microphone input can leave a valid but truncated transcript.
        if (samples * 1000 / SAMPLE_RATE + CAPTURE_SLACK_MS < heldMs) return cancel()
        phase = 'flushed'
        stopCapture()
      } else if (data instanceof ArrayBuffer && data.byteLength) {
        if (!samples && performance.now() - started > CAPTURE_SLACK_MS + FRAME_MS) return cancel()
        samples += data.byteLength / 2
        // Never discard the start of a sentence to make room for newer PCM.
        bytes += data.byteLength
        if (bytes > MAX_BYTES) return cancel()
        pending.push(data)
      } else return cancel()
      drain()
    }
    source.connect(node)
  }

  async function connect() {
    const response = await fetch('/api/voice', { signal: controller.signal })
    if (!response.ok) return cancel()
    const { sttStreaming } = await response.json()
    if (phase === 'closed') return
    if (sttStreaming !== 'realtime' && sttStreaming !== 'segments') return cancel()
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${protocol}//${location.host}/api/stt/stream`
    socket = approval ? new WebSocket(url, ['ob-speech.' + approval]) : new WebSocket(url)
    socket.onerror = socket.onclose = cancel
    socket.onmessage = ({ data }) => {
      if (phase === 'closed') return
      try {
        const { type, text } = JSON.parse(data)
        if (type === 'ready' && !ready) {
          ready = true
          drain()
        } else if (type === 'partial' && sentAudio && typeof text === 'string') {
          onPartial(text)
        } else if (type === 'done' && phase === 'waiting' && typeof text === 'string') {
          settle(text)
        } else cancel()
      } catch {
        cancel()
      }
    }
  }

  // Capture and capability discovery race independently. Release can precede
  // ready: the port's FIFO flush acknowledgement seals the queue in that case.
  void capture().catch(cancel)
  void connect().catch(cancel)
  return {
    cancel,
    finish() {
      if (phase !== 'holding') return result
      heldMs = performance.now() - started
      if (!node || heldMs < MIN_HOLD_MS) {
        cancel()
        return result
      }
      phase = 'flushing'
      finishTimer = setTimeout(cancel, 2000) // local worklet acknowledgement only
      try {
        node.port.postMessage('flush')
      } catch {
        cancel()
      }
      return result
    },
  }
}
