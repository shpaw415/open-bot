import { expect, test } from 'bun:test'
import { devShell } from './plugin-dev-shell'

function simulate(html: string) {
  const replies: unknown[] = []
  const requests: unknown[] = []
  const controls = new Map<string, any>()
  function el(id: string) {
    if (!controls.has(id)) controls.set(id, { value: 'allow', append() {}, prepend() {} })
    return controls.get(id)
  }
  Object.assign(el('thread'), { value: 'a', selectedOptions: [{ text: 'A', dataset: {} }] })
  el('agent').value = 'deny'
  const frame = {
    src: '', contentWindow: { postMessage: (data: unknown) => replies.push(data) },
    cloneNode: () => ({ ...frame }), replaceWith(next: { src: string }) { frame.src = next.src },
  }
  const document = { getElementById: el, querySelector: () => frame, createElement: el, addEventListener() {} }
  let receive!: (event: object) => Promise<void>
  const window = { addEventListener(_: string, listener: typeof receive) { receive = listener } }
  const fetch = async (path: string, init: RequestInit) => {
    requests.push([path, init.credentials, JSON.parse(String(init.body))])
    return Response.json({ ok: true, value: [] })
  }
  const script = html.match(/<script>(.*?)<\/script>/s)![1]!
  new Function('window', 'document', 'fetch', script)(window, document, fetch)
  const send = (data: object, source: object = frame.contentWindow) =>
    receive({ source, data: { source: 'open-bot-frame', ...data } })
  return { replies, requests, el, frame, send }
}

const options = { pluginId: 'notes', actionId: 'edit', hasDatabase: true, frozen: true }

test('single Bun bundle boots safely and only accepts its own frame', async () => {
  const build = await Bun.build({ entrypoints: [import.meta.dir + '/plugin-dev-shell.ts'], target: 'bun' })
  expect(build.outputs).toHaveLength(1)
  const bundled = await import('data:text/javascript;base64,' + Buffer.from(await build.outputs[0]!.text()).toString('base64'))
  const pluginId = '</script>&x=1'
  const html = bundled.devShell({ ...options, pluginId })
  expect(html).toContain('sandbox="allow-scripts"')
  const { frame, send, replies, el, requests } = simulate(html)
  expect(new URL(frame.src, 'http://localhost/').searchParams.get('obplugin')).toBe(pluginId)
  await send({ type: 'db-write', id: 'fake' }, {})
  expect(replies).toHaveLength(0)
  await send({ type: 'ob-ready' })
  expect(replies).toContainEqual(expect.objectContaining({ source: 'open-bot-shell', type: 'ob-capabilities' }))
  el('pause').onclick()
  expect(replies.at(-1)).toMatchObject({ type: 'ob-window', state: { visible: false } })
  const request = { type: 'agent-request', id: '1', thread: 'a', text: 'Hello' }
  await send(request)
  expect(replies.at(-1)).toMatchObject({ ok: false })
  el('agent').value = 'queued'
  await send(request)
  expect(replies.at(-1)).toEqual({ source: 'open-bot-shell', id: '1', ok: true, value: { status: 'queued' } })
  expect(requests).toHaveLength(0)
})

test('storage uses host thread, DB receives raw message and notifies after write', async () => {
  const { send, requests, replies, el } = simulate(devShell(options))
  el('thread').value = 'b'
  el('thread').onchange()
  const message = { source: 'open-bot-frame', type: 'storage-keys', id: '1', thread: 'a' }
  const write = { source: 'open-bot-frame', type: 'db-write', id: '2', stmts: [] }
  await send(message)
  await send(write)
  expect(requests).toEqual([['./storage', 'omit', { message, thread: 'b' }], ['./db', 'omit', write]])
  expect(replies.at(-1)).toMatchObject({ type: 'db-changed', seq: 1 })
})
