import { afterEach, expect, jest, test } from 'bun:test'
import { startVoiceStream } from './voice-stream-client'
import { voiceWorklet } from './voice-stream-worklet'

const restore: (() => void)[] = []
afterEach(() => {
  while (restore.length) restore.pop()!()
  jest.useRealTimers()
})

function fixture(approval?: string) {
  jest.useFakeTimers()
  const sent: (ArrayBuffer | string)[] = []
  const partials: string[] = []
  const urls: string[] = []
  const stop = jest.fn()
  const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream
  let closed = false
  let disconnected = false
  let connected = false
  let workletOptions: AudioWorkletNodeOptions | undefined
  let socket!: Socket
  class Socket {
    static OPEN = 1
    readyState = 1
    bufferedAmount = 0
    onmessage!: (event: { data: string }) => void
    onclose!: () => void
    constructor(url: string, readonly protocols?: string[]) { socket = this; urls.push(url) }
    send(data: ArrayBuffer | string) { sent.push(data) }
    close() { this.readyState = 3 }
  }
  const port = {
    onmessage: (_: { data: unknown }) => {},
    postMessage: jest.fn(),
    close: jest.fn(),
  }
  let configure!: (response: Response) => void
  const config = new Promise<Response>((resolve) => { configure = resolve })
  const globals = {
    fetch: (url: string) => { urls.push(url); return config },
    location: new URL('https://example.test:9443/chat'),
    WebSocket: Socket,
    AudioContext: class {
      audioWorklet = { addModule: async () => {} }
      sampleRate = 48000
      constructor(options?: AudioContextOptions) { if (options?.sampleRate) throw Error('rate override') }
      createMediaStreamSource() {
        return { connect() { connected = true }, disconnect() { disconnected = true } }
      }
      async close() { closed = true }
    },
    AudioWorkletNode: class {
      port = port
      constructor(context: AudioContext, name: string, options: AudioWorkletNodeOptions) {
        if (context.sampleRate !== 48000 || options.channelCount !== 1 || name !== 'voice-pcm') throw Error()
        workletOptions = options
      }
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key)
    restore.push(() => {
      if (old) Object.defineProperty(globalThis, key, old)
      else Reflect.deleteProperty(globalThis, key)
    })
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  const client = startVoiceStream(stream, (text) => partials.push(text), approval)
  restore.push(client.cancel)
  return {
    ...client, sent, partials, urls, port,
    get connected() { return connected },
    get workletOptions() { return workletOptions },
    get socket() { return socket },
    async config(sttStreaming?: string) {
      configure(Response.json({ sttStreaming }))
      await config
      await Promise.resolve()
    },
    frame(data: unknown) { port.onmessage({ data }) },
    server(type: string, text?: string) { socket.onmessage({ data: JSON.stringify({ type, text }) }) },
    checkCleanup() {
      expect(closed && disconnected).toBe(true)
      expect(stop).not.toHaveBeenCalled()
      if (socket) expect(socket.readyState).toBe(3)
    },
  }
}

test('captures during discovery, waits 700 ms, forwards snapshots and flushes once', async () => {
  const f = fixture()
  await Promise.resolve()
  expect(f.connected).toBe(true)
  const first = new ArrayBuffer(700 * 48)
  f.frame(first)
  await f.config('realtime')
  expect(f.urls).toEqual(['/api/voice', 'wss://example.test:9443/api/stt/stream'])
  f.server('ready')
  jest.advanceTimersByTime(699)
  expect(f.sent).toEqual([])
  jest.advanceTimersByTime(1)
  expect(f.sent).toEqual([first])
  f.server('partial', 'hi')
  f.server('partial', 'high tide')
  expect(f.partials).toEqual(['hi', 'high tide'])
  const result = f.finish()
  expect(f.finish()).toBe(result)
  expect(f.port.postMessage).toHaveBeenCalledWith('flush')
  const tail = new ArrayBuffer(12)
  f.frame(tail)
  expect(f.sent).toEqual([first, tail])
  f.frame('flushed')
  expect(f.sent).toEqual([first, tail, 'finish'])
  f.server('done', 'High tide.')
  expect(await result).toBe('High tide.')
  f.checkCleanup()
})

test('segments: ready after release still drains in capture order', async () => {
  const f = fixture()
  await f.config('segments')
  f.frame(new ArrayBuffer(800 * 48))
  jest.advanceTimersByTime(800)
  const result = f.finish()
  f.frame(new ArrayBuffer(8))
  f.frame('flushed')
  expect(f.sent).toEqual([])
  jest.advanceTimersByTime(10_000)
  f.server('ready')
  expect(f.sent.map(x => typeof x === 'string' ? x : x.byteLength)).toEqual([800 * 48, 8, 'finish'])
  jest.advanceTimersByTime(16_000)
  f.server('done', 'ok')
  expect(await result).toBe('ok')
  f.checkCleanup()
})

test('short hold discards all audio even with a ready socket', async () => {
  const f = fixture()
  await f.config('realtime')
  f.server('ready')
  f.frame(new ArrayBuffer(960))
  jest.advanceTimersByTime(699)
  expect(await f.finish()).toBeNull()
  jest.advanceTimersByTime(5000)
  expect(f.sent).toEqual([])
  f.checkCleanup()
})

for (const mode of ['none', undefined, 'unknown']) {
  test(`no socket for ${mode} capability`, async () => {
    const f = fixture()
    await f.config(mode)
    expect(f.urls).toEqual(['/api/voice'])
    f.checkCleanup()
    expect(await f.finish()).toBeNull()
  })
}

test('cancel during setup prevents late connection', async () => {
  const f = fixture()
  f.cancel()
  await f.config('segments')
  expect(f.connected).toBe(false)
  expect(f.urls).toEqual(['/api/voice'])
  f.checkCleanup()
})

test('late worklet startup falls back before connecting the source', async () => {
  const f = fixture()
  jest.advanceTimersByTime(300)
  await f.config('segments')
  expect(f.connected).toBe(false)
  expect(await f.finish()).toBeNull()
  f.checkCleanup()
})

test('late first PCM frame cannot start a clipped stream', async () => {
  const f = fixture()
  await f.config('realtime')
  f.server('ready')
  jest.advanceTimersByTime(350)
  f.frame(new ArrayBuffer(960))
  jest.advanceTimersByTime(700)
  expect(f.sent).toEqual([])
  expect(await f.finish()).toBeNull()
  f.checkCleanup()
})

test('insufficient PCM coverage discards even a plausible transcript', async () => {
  const f = fixture()
  await f.config('realtime')
  f.server('ready')
  f.frame(new ArrayBuffer(700 * 48))
  jest.advanceTimersByTime(1200)
  const result = f.finish()
  f.frame('flushed')
  expect(f.sent).not.toContain('finish')
  f.server('done', 'incomplete')
  expect(await result).toBeNull()
  f.checkCleanup()
})

test('dictation batches ten seconds of PCM before ready and flushes a short tail in order', async () => {
  const f = fixture()
  await f.config('segments')
  const { pcm, messages } = processor(48000, f.workletOptions)
  const input = new Float32Array(4800)
  for (let i = 0; i < 100; i++) {
    jest.advanceTimersByTime(100)
    pcm.process([[input.fill(i / 100)]])
    for (const message of messages.splice(0)) f.frame(message)
  }
  expect(f.sent).toBeEmpty()
  f.server('ready')
  expect(f.sent).toHaveLength(100)
  expect(f.sent.every((frame, i) => frame instanceof ArrayBuffer && frame.byteLength === 4800 &&
    new Int16Array(frame).every(sample => sample === Math.round(Math.fround(i / 100) * 32767)))).toBe(true)
  pcm.process([[Float32Array.of(-1, -1)]])
  const result = f.finish()
  pcm.port.onmessage({ data: 'flush' })
  for (const message of messages) f.frame(message)
  expect(f.sent.slice(100)).toEqual([Int16Array.of(-32768).buffer, 'finish'])
  f.server('done', 'ok')
  expect(await result).toBe('ok')
})

for (const failure of ['overflow', 'setup timeout', 'error', 'close', 'flush timeout', 'final timeout', 'cancel']) {
  test(`${failure} resolves null and cleans up`, async () => {
    const f = fixture()
    await f.config('realtime')
    f.frame(new ArrayBuffer(700 * 48))
    jest.advanceTimersByTime(700)
    if (failure === 'overflow') f.frame(new ArrayBuffer(624_000))
    else if (failure === 'setup timeout') jest.advanceTimersByTime(14_000)
    else {
      f.server('ready')
      f.finish()
      if (failure !== 'flush timeout') f.frame('flushed')
      if (failure === 'error') f.server('error')
      else if (failure === 'close') f.socket.onclose()
      else if (failure === 'cancel') f.cancel()
      else jest.advanceTimersByTime(19_000)
    }
    f.checkCleanup()
    f.server('partial', 'late')
    expect(f.partials).toEqual([])
    expect(await f.finish()).toBeNull()
  })
}

function processor(rate: number, options?: AudioWorkletNodeOptions) {
  const messages: unknown[] = []
  class Processor {
    port = {
      postMessage(data: unknown) { messages.push(data) },
      onmessage: (_: { data: string }) => {},
    }
  }
  type PCM = Processor & { process(inputs: Float32Array[][]): boolean }
  let pcm!: PCM
  new Function('sampleRate', 'AudioWorkletProcessor', 'registerProcessor', voiceWorklet)(
    rate, Processor, (name: string, Worklet: new (options?: AudioWorkletNodeOptions) => PCM) => {
      expect(name).toBe('voice-pcm')
      pcm = new Worklet(options)
    },
  )
  return { pcm, messages }
}

for (const rate of [44100, 48000, 16000]) {
  test(`resamples ${rate} Hz across quanta without drift`, () => {
    const { pcm, messages } = processor(rate)
    const audio = new Float32Array(rate).fill(0.5)
    for (let i = 0; i < rate; i += 128) pcm.process([[audio.subarray(i, i + 128)]])
    pcm.port.onmessage({ data: 'flush' })
    expect(messages.pop()).toBe('flushed')
    expect(messages).toHaveLength(50)
    expect(messages.every(m => m instanceof ArrayBuffer && m.byteLength === 960 &&
      new Int16Array(m).every(s => s === 16384))).toBe(true)
  })
}

test('48 kHz averages adjacent samples and preserves an unpaired tail', () => {
  const { pcm, messages } = processor(48000)
  pcm.process([[Float32Array.of(1)]])
  pcm.process([[Float32Array.of(-1, -0.5)]])
  pcm.port.onmessage({ data: 'flush' })
  expect(new Int16Array(messages[0] as ArrayBuffer)).toEqual(Int16Array.of(0, -16384))
})

test('worklet packs clipped PCM16 LE across quanta and flushes the exact tail', () => {
  const { pcm, messages } = processor(24000)
  pcm.process([[new Float32Array(479)]])
  pcm.process([[Float32Array.of(-2, 2, -0.5, 0.5)]])
  expect(messages).toHaveLength(1)
  pcm.port.onmessage({ data: 'flush' })
  expect(new Uint8Array(messages[0] as ArrayBuffer).slice(958)).toEqual(Uint8Array.of(0, 128))
  expect(new Uint8Array(messages[1] as ArrayBuffer)).toEqual(Uint8Array.of(255, 127, 0, 192, 0, 64))
  expect(messages[2]).toBe('flushed')
  expect(pcm.process([[Float32Array.of(1)]])).toBe(false)
})

test('approved streaming carries the speech token only in the selected websocket subprotocol', async () => {
  const f = fixture('review-token')
  await f.config('realtime')
  expect(f.urls).toEqual(['/api/voice', 'wss://example.test:9443/api/stt/stream'])
  expect(f.socket.protocols).toEqual(['ob-speech.review-token'])
})
