import { afterEach, expect, jest, test } from 'bun:test'
import { startRealtime } from './companion-realtime'

const restore: (() => void)[] = []
const tick = setImmediate
const settle = () => new Promise<void>(resolve => tick(resolve))
afterEach(() => {
  while (restore.length) restore.pop()!()
  jest.useRealTimers()
})

function replace(key: string, value: unknown) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key)
  restore.push(() => {
    if (old) Object.defineProperty(globalThis, key, old)
    else Reflect.deleteProperty(globalThis, key)
  })
  Object.defineProperty(globalThis, key, { configurable: true, value })
}

const url = 'wss://example.test/relay?ticket=secret'
const tools = [{ type: 'function', name: 'task', parameters: { type: 'object' } }]
const delta = btoa('\x00\x80\x00\x40'.repeat(240)) // 20 ms, alternating -1 and +0.5
const fn = { type: 'function_call', id: 'item', name: 'task', call_id: 'a', arguments: '{"x":1}' }

class Source {
  buffer!: { samples: Float32Array; rate: number }
  connect = jest.fn()
  disconnect = jest.fn()
  stop = jest.fn()
  start = jest.fn()
  onended!: () => void
}

function fixture(call: Parameters<typeof startRealtime>[0]['call'] = async () => ({ running: true })) {
  jest.useFakeTimers()
  const events: [string, unknown][] = []
  const sent: (Record<string, unknown> & { item?: Record<string, unknown> })[] = []
  const urls: string[] = []
  const track = { stop: jest.fn(), enabled: true, onended: () => {} }
  const permission = Promise.withResolvers<void>()
  const getUserMedia = jest.fn(async () => {
    await permission.promise
    return { getTracks: () => [track] }
  })
  const mic = { connect: jest.fn(), disconnect: jest.fn() }
  const port = { onmessage: (_: { data: ArrayBuffer }) => {}, close: jest.fn() }
  const sources: Source[] = []
  const context = {
    currentTime: 0,
    resume: jest.fn(async () => {}), close: jest.fn(async () => {}),
    audioWorklet: { addModule: jest.fn(async () => {}) },
    createMediaStreamSource: () => mic,
    createBufferSource() {
      const source = new Source()
      sources.push(source)
      return source
    },
    createBuffer(_: number, length: number, rate: number) {
      const samples = new Float32Array(length)
      return { rate, samples, getChannelData: () => samples, copyToChannel: (data: Float32Array) => samples.set(data) }
    },
  }
  let socket!: Socket
  class Socket {
    static OPEN = 1
    readyState = 1
    bufferedAmount = 0
    onopen!: () => void
    onmessage!: (e: { data: string }) => void
    onclose!: (e: { code: number; reason?: string }) => void
    constructor(address: string) { urls.push(address); socket = this }
    send(data: string) { sent.push(JSON.parse(data)) }
    close() { this.readyState = 3 }
  }
  replace('WebSocket', Socket)
  replace('navigator', { mediaDevices: { getUserMedia } })
  replace('AudioContext', class { constructor() { return context } })
  replace('AudioWorkletNode', class { port = port; disconnect = jest.fn() })
  const client = startRealtime({ url, voice: 'eve', instructions: 'hello', tools, call,
    emit: (type, data) => events.push([type, data]),
  })
  restore.push(client.stop)
  function server(type: string, fields = {}) { socket.onmessage({ data: JSON.stringify({ type, ...fields }) }) }
  return {
    ...client, getUserMedia, track, mic, port, permission, sent, events, urls, sources, context, server,
    get socket() { return socket },
    get types() { return events.map(([type]) => type) },
    data(type: string) { return events.filter(([t]) => type === t).map(([, value]) => value) },
    frame() { port.onmessage({ data: Uint8Array.from(atob(delta), c => c.charCodeAt(0)).buffer }) },
    async open(ready = true) {
      permission.resolve()
      await settle()
      socket.onopen()
      if (ready) server('session.updated')
    },
    created(id = 'r') { server('response.created', { response: { id } }) },
    done(id = 'r', extra = {}) { server('response.done', { response: { id, status: 'completed', ...extra } }) },
  }
}

test('mic permission and worklet before billing; audio only after session.updated, mute gates PCM', async () => {
  const f = fixture()
  expect(f.getUserMedia).toHaveBeenCalledTimes(1)
  expect(f.context.resume).toHaveBeenCalledTimes(1)
  expect(f.urls).toEqual([])
  await f.open(false)
  expect(f.urls).toEqual([url])
  expect(f.mic.connect).toHaveBeenCalledTimes(1)
  f.frame()
  f.server('session.created')
  expect(f.events).toEqual([])
  const format = { type: 'audio/pcm', rate: 24000 }
  expect(f.sent).toEqual([{ type: 'session.update', session: {
    voice: 'eve', instructions: 'hello', tools, turn_detection: { type: 'server_vad' },
    audio: { input: { format }, output: { format } },
  } }])
  f.server('session.updated')
  f.server('session.updated')
  expect(f.types).toEqual(['ready', 'listening'])
  f.mute(true)
  f.frame()
  expect(f.track.enabled).toBe(false)
  expect(f.sent).toHaveLength(1)
  f.mute(false)
  f.frame()
  expect(f.data('audioLevel')).toEqual([0, 1])
  expect(f.sent[1]).toEqual({ type: 'input_audio_buffer.append', audio: delta })
})

test('stop during permission disposes a late grant; denial is safe and neither opens a socket', async () => {
  const f = fixture()
  f.stop()
  f.permission.resolve()
  await settle()
  expect(f.track.stop).toHaveBeenCalledTimes(1)
  expect(f.types).toEqual(['ended'])
  expect(f.urls).toEqual([])
  const denied = fixture()
  denied.permission.reject(new Error('secret'))
  await settle()
  expect(denied.types).toEqual(['error', 'ended'])
  expect(JSON.stringify(denied.events)).not.toContain('secret')
  expect(denied.urls).toEqual([])
  expect(denied.context.close).toHaveBeenCalledTimes(1)
})

test('server VAD owns turns, transcripts finalize once even with textless done and duplicate output items', async () => {
  const f = fixture()
  await f.open()
  f.server('input_audio_buffer.speech_started')
  f.server('conversation.item.input_audio_transcription.updated', { transcript: 'wrong' })
  f.server('input_audio_buffer.speech_stopped')
  expect(f.types).toEqual(['ready', 'listening', 'thinking'])
  f.created()
  const user = { item_id: 'u', transcript: 'Hello!' }
  f.server('conversation.item.input_audio_transcription.completed', user)
  f.server('conversation.item.input_audio_transcription.completed', user)
  f.server('response.output_audio_transcript.delta', { item_id: 'm', delta: 'Good ' })
  f.server('response.output_audio_transcript.delta', { item_id: 'm', delta: 'morning' })
  expect(f.data('transcript')).toHaveLength(1)
  f.server('response.output_audio_transcript.done', { item_id: 'm' })
  f.server('response.output_item.done', { item: { id: 'm', role: 'assistant', content: [{ transcript: 'Good morning' }] } })
  f.done()
  f.created('next')
  f.server('response.audio_transcript.done', { item_id: 'n', transcript: 'Hi' })
  f.done('next')
  expect(f.data('transcript')).toEqual([
    { role: 'user', text: 'Hello!' }, { role: 'assistant', text: 'Good morning' }, { role: 'assistant', text: 'Hi' },
  ])
  expect(f.sent).toHaveLength(1)
})

test('barge-in truncates queued PCM at heard duration; stale frames and cancellation cannot stop the next turn', async () => {
  const f = fixture()
  await f.open()
  f.created()
  const chunk = { response_id: 'r', item_id: 'msg', delta }
  f.server('response.output_audio.delta', chunk)
  f.server('response.audio.delta', chunk)
  expect(f.sources[0].buffer.rate).toBe(24000)
  expect([...f.sources[0].buffer.samples.slice(0, 2)]).toEqual([-1, 0.5])
  expect(f.sources[1].start).toHaveBeenCalledWith(0.02)
  f.context.currentTime = 0.03125
  f.sources[0].onended()
  expect(f.types.at(-1)).toBe('speaking')
  f.server('input_audio_buffer.speech_started')
  expect(f.sources[1].stop).toHaveBeenCalledTimes(1)
  expect(f.types.slice(-2)).toEqual(['interrupted', 'listening'])
  expect(f.sent.slice(1)).toEqual([{ type: 'conversation.item.truncate', item_id: 'msg', content_index: 0, audio_end_ms: 31 }])
  f.server('input_audio_buffer.speech_stopped')
  f.created('new')
  f.server('response.output_audio.delta', chunk)
  f.server('response.output_audio_transcript.done', { ...chunk, transcript: 'late' })
  f.done('r', { status: 'cancelled' })
  expect(f.sources).toHaveLength(2)
  expect(f.data('transcript')).toEqual([])
  f.server('response.audio.delta', { ...chunk, response_id: 'new' })
  expect(f.sources[2].start).toHaveBeenCalledWith(0.03125)
  f.interrupt()
  expect(f.sent.at(-2)).toEqual({ type: 'response.cancel', response_id: 'new' })
  expect(f.sources[2].stop).toHaveBeenCalledTimes(1)
})

test('notifications wait for VAD, generation and actual playback drain, then coalesce at a pause', async () => {
  const f = fixture()
  f.notify('one')
  await f.open()
  jest.advanceTimersByTime(400)
  f.server('input_audio_buffer.speech_started')
  jest.advanceTimersByTime(1000)
  f.server('input_audio_buffer.speech_stopped')
  jest.advanceTimersByTime(1000)
  f.created()
  f.notify('two')
  f.server('response.output_audio.delta', { delta })
  f.done()
  jest.advanceTimersByTime(1500)
  expect(f.types.at(-1)).toBe('speaking')
  f.sources[0].onended()
  jest.advanceTimersByTime(499)
  expect(f.sent).toHaveLength(1)
  jest.advanceTimersByTime(1)
  expect(f.sent.slice(1)).toEqual([
    { type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'one\ntwo' }] } },
    { type: 'response.create' },
  ])
  expect(f.types.at(-1)).toBe('thinking')
})

test('manual interrupt while thinking cancels the incoming response without executing stale tools', async () => {
  const call = jest.fn(async () => ({}))
  const f = fixture(call)
  await f.open()
  f.server('input_audio_buffer.speech_started')
  f.mute(true)
  f.frame()
  expect(f.sent.at(-1)?.audio).toBe(btoa('\0'.repeat(960)))
  f.server('input_audio_buffer.speech_stopped')
  f.interrupt()
  f.created()
  expect(f.sent.at(-1)).toEqual({ type: 'response.cancel', response_id: 'r' })
  f.server('response.audio.delta', { response_id: 'r', delta })
  f.done('r', { output: [fn] })
  expect(call).not.toHaveBeenCalled()
  expect(f.sources).toHaveLength(0)
  f.created('next')
  f.server('response.audio.delta', { response_id: 'next', delta })
  expect(f.types.at(-1)).toBe('speaking')
})

test('setup timeout and protocol errors close the socket without exposing upstream details', async () => {
  const f = fixture()
  await f.open(false)
  jest.advanceTimersByTime(30_000)
  expect(f.types).toEqual(['error', 'ended'])
  expect(f.socket.readyState).toBe(3)
  const g = fixture()
  await g.open()
  g.server('error', { error: { message: 'secret' } })
  expect(g.types.slice(-2)).toEqual(['error', 'ended'])
  expect(JSON.stringify(g.events)).not.toContain('secret')
  expect(g.track.stop).toHaveBeenCalledTimes(1)
})

test('correlates parallel function receipts by call_id; dedupes before awaiting and continues once', async () => {
  const slow = Promise.withResolvers<unknown>()
  const call = jest.fn(async (_: string, args: Record<string, unknown>) => args.x === 1 ? slow.promise : { running: true })
  const f = fixture(call)
  await f.open()
  f.created()
  f.server('response.output_item.added', { item: { ...fn, arguments: '' } })
  f.server('response.function_call_arguments.delta', { item_id: 'item', delta: '{"x":' })
  f.server('response.function_call_arguments.delta', { call_id: 'a', delta: '1}' })
  f.server('response.function_call_arguments.done', { item_id: 'item' })
  f.server('response.output_item.done', { item: fn })
  const second = { name: 'task', call_id: 'b', arguments: '{"x":2}' }
  f.server('response.function_call_arguments.done', second)
  f.server('response.function_call_arguments.done', second)
  await settle()
  expect(call.mock.calls).toEqual([['task', { x: 1 }], ['task', { x: 2 }]])
  expect(f.sent.slice(1)).toEqual([{ type: 'conversation.item.create', item: {
    type: 'function_call_output', call_id: 'b', output: '{"running":true}',
  } }])
  f.done('r', { output: [fn] })
  expect(f.sent).toHaveLength(2)
  slow.resolve({ started: 'job' })
  await settle()
  expect(f.sent.slice(2)).toEqual([
    { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'a', output: '{"started":"job"}' } },
    { type: 'response.create' },
  ])
  expect(call).toHaveBeenCalledTimes(2)
})

test('bad arguments, undeclared functions and thrown errors produce safe outputs, not extra calls', async () => {
  const call = jest.fn(async () => { throw new Error('secret') })
  const f = fixture(call)
  await f.open()
  f.created()
  f.done('r', { output: [fn, { ...fn, call_id: 'b', arguments: '[]' },
    { ...fn, call_id: 'c', name: 'unknown' }, { ...fn, call_id: 'd', arguments: '{' }] })
  await settle()
  expect(call).toHaveBeenCalledTimes(1)
  expect(f.sent.slice(1, 5).map(e => e.item!.call_id).sort()).toEqual(['a', 'b', 'c', 'd'])
  expect(f.sent.filter(e => e.type === 'response.create')).toHaveLength(1)
  expect(JSON.stringify(f.sent)).not.toContain('secret')
})

test('disconnect releases resources once and silences pending results and notices', async () => {
  const job = Promise.withResolvers<unknown>()
  const f = fixture(() => job.promise)
  await f.open()
  f.created()
  f.server('response.output_item.done', { item: fn })
  f.server('response.audio.delta', { delta })
  f.notify('later')
  f.socket.onclose({ code: 1006, reason: 'secret' })
  f.stop()
  job.resolve('late')
  await settle()
  jest.advanceTimersByTime(60000)
  expect(f.sent).toHaveLength(1)
  expect(f.types.slice(-2)).toEqual(['error', 'ended'])
  expect(f.data('ended')).toHaveLength(1)
  expect(JSON.stringify(f.events)).not.toContain('secret')
  for (const release of [f.mic.disconnect, f.context.close, f.track.stop, f.port.close, f.sources[0].stop])
    expect(release).toHaveBeenCalledTimes(1)
})
