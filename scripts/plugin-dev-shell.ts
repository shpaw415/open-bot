type Options = {
  pluginId: string
  actionId: string
  hasDatabase: boolean
  frozen: boolean
}

// Serialized into the page. Keep all runtime dependencies inside this function.
function host({ pluginId, actionId, hasDatabase, frozen }: Options) {
  const el = (id: string) => document.getElementById(id)!
  const select = (id: string) => el(id) as HTMLSelectElement
  const thread = select('thread')
  const theme = select('theme')
  const viewport = select('viewport')
  const agent = select('agent')
  const events = el('events')
  let frame = document.querySelector('iframe')!
  let suspended = false
  let seq = 0
  el('identity').textContent = [pluginId, actionId].filter(Boolean).join(' / ')

  function inspect(label: string, data: unknown) {
    const row = document.createElement('details')
    const title = document.createElement('summary')
    const body = document.createElement('pre')
    title.textContent = new Date().toISOString().slice(11, 19) + '  ' + label.slice(0, 80)
    try {
      let budget = 300
      const text = JSON.stringify(data, (_, v) => {
        if (--budget < 0) throw new Error('large event')
        return typeof v === 'string' && v.length > 1024 ? v.slice(0, 1024) + '…' : v
      }, 2)
      body.textContent = text.length > 4096 ? text.slice(0, 4096) + '…' : text
    } catch {
      body.textContent = 'Preview unavailable: large or non-JSON event.'
    }
    row.append(title, body)
    events.prepend(row)
    if (events.childElementCount > 100) events.lastElementChild!.remove()
  }

  function send(label: string, data: object) {
    const envelope = { source: 'open-bot-shell', ...data }
    frame.contentWindow?.postMessage(envelope, '*')
    inspect('→ ' + label, envelope)
  }
  function currentThread() {
    const option = thread.selectedOptions[0]!
    return thread.value ? { id: thread.value, title: option.text, persona: option.dataset.persona || null } : null
  }
  function context() {
    send('ob-context', { type: 'ob-context', context: {
      plugin: { id: pluginId || null }, action: { id: actionId || null }, thread: currentThread(),
    } })
  }
  function colors() {
    const mode = theme.value
    const tokens = mode === 'dark'
      ? { background:'#111827', surface:'#1f2937', text:'#f9fafb', muted:'#bac6d6', border:'#475569', accent:'#5eead4', primary:'#93c5fd' }
      : { background:'#f8fafc', surface:'#ffffff', text:'#111827', muted:'#475569', border:'#cbd5e1', accent:'#047857', primary:'#1d4ed8' }
    send('ob-theme', { type: 'ob-theme', mode, tokens })
  }
  function visibility() {
    const visible = !suspended && !document.hidden
    send('ob-window', { type: 'ob-window', state: { visible, active: visible, split: !!actionId } })
  }
  function capabilities() {
    const names = ['pane', 'pane.setWidth']
    if (select('storage').value === 'allow') names.push('storage', 'storage.get', 'storage.set', 'storage.remove', 'storage.keys')
    if (thread.value && agent.value !== 'deny') names.push('agent', 'agent.request')
    send('ob-capabilities', { type: 'ob-capabilities', capabilities: names })
  }

  const local: RequestInit = { credentials: 'omit', redirect: 'error', mode: 'same-origin', cache: 'no-store' }
  const fail = (code: string, message: string) => ({ ok: false, error: { code, message } })
  async function post(path: './db' | './storage', payload: unknown) {
    try {
      const response = await fetch(path, {
        ...local, method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(20000),
      })
      const result = await response.json() as { ok: boolean; value?: unknown; error?: {code: string; message: string} | string }
      if (response.ok && result.ok === true) return { ok: true, value: result.value }
      if (typeof result.error === 'string') return fail('unavailable', result.error)
      if (result.error?.code) return fail(result.error.code, result.error.message || result.error.code)
    } catch { /* A failed write must not be replayed. */ }
    return fail('unavailable', 'No valid response from ' + path)
  }
  async function handle(message: Record<string, unknown>) {
    switch (message.type) {
      case 'agent-request':
        if (agent.value === 'deny') return fail('permission_denied', 'Agent requests disabled')
        if (!thread.value || message.thread !== thread.value) return fail('thread_changed', 'Select the current thread')
        if (typeof message.text !== 'string' || !message.text.trim()) return fail('invalid_request', 'Missing text')
        return { ok: true, value: { status: agent.value } }
      case 'storage-get': case 'storage-set': case 'storage-remove': case 'storage-keys':
        if (select('storage').value !== 'allow') return fail('permission_denied', 'Storage disabled')
        return post('./storage', { message, thread: thread.value || null })
      case 'db-status': case 'db-query': case 'db-write': case 'db-sync':
        if (!hasDatabase) return fail('unavailable', 'No database declared')
        if (select('database').value !== 'allow') return fail('permission_denied', 'Database disabled')
        return post('./db', message)
      case 'pane-width': {
        const width = message.width
        if (typeof width !== 'number' || !(width >= .25 && width <= .75)) return fail('invalid_width', 'Expected 0.25–0.75')
        viewport.value = 'pane'
        frame.style.width = width * 100 + '%'
        return { ok: true }
      }
      default: return fail('unavailable', 'Unsupported in the local simulator')
    }
  }
  window.addEventListener('message', async event => {
    const message = event.data
    if (!event.source || event.source !== frame.contentWindow || message?.source !== 'open-bot-frame') return
    const { type, id } = message
    if (typeof type !== 'string') return
    inspect('← ' + type, message)
    if (type === 'ob-ready') {
      el('state').textContent = suspended ? 'Suspended' : 'Connected'
      context()
      colors()
      visibility()
      capabilities()
      return
    }
    if (typeof id !== 'string' || type.startsWith('ob-tour-')) return
    const result = await handle(message)
    if (event.source !== frame.contentWindow) return
    send(type + (result.ok ? ' · OK' : ' · Error'), { id, ...result })
    if (type === 'db-write' && result.ok) send('db-changed', { type: 'db-changed', seq: ++seq })
  })

  function reload() {
    const active = currentThread()
    const params = new URLSearchParams({
      obplugin: pluginId, obaction: actionId, obthread: active?.id || '',
      obtitle: active?.title || '', obpersona: active?.persona || '',
    })
    // Give each build a fresh WindowProxy so late replies cannot cross reloads.
    const next = frame.cloneNode(false) as HTMLIFrameElement
    next.src = './frame?' + params
    frame.replaceWith(next)
    frame = next
    el('state').textContent = 'Waiting for bridge…'
  }
  thread.onchange = () => { capabilities(); context() }
  theme.onchange = colors
  agent.onchange = select('storage').onchange = capabilities
  viewport.onchange = () => { frame.style.width = viewport.value }
  el('clear').onclick = () => events.replaceChildren()
  el('reload').onclick = reload
  el('pause').onclick = () => {
    suspended = !suspended
    frame.inert = suspended
    el('pause').textContent = suspended ? 'Resume' : 'Suspend'
    el('state').textContent = suspended ? 'Suspended' : 'Running'
    visibility()
  }
  document.addEventListener('visibilitychange', visibility)
  reload()
  let previous: string | undefined
  async function poll() {
    try {
      const response = await fetch('./revision', { ...local, signal: AbortSignal.timeout(5000) })
      const { revision } = await response.json() as { revision: string }
      if (!response.ok || typeof revision !== 'string') throw new Error('Invalid revision')
      if (previous !== undefined && previous !== revision) reload()
      previous = revision
      el('watch').textContent = 'Watching files'
    } catch {
      el('watch').textContent = 'Watch offline · retrying'
    }
    setTimeout(poll, 1000)
  }
  if (!frozen) void poll()
}

export function devShell({ pluginId, actionId, hasDatabase, frozen }: Options): string {
  const config = JSON.stringify({ pluginId, actionId, hasDatabase, frozen }).replaceAll('<', '\\u003c')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-src 'self'; connect-src 'self'; base-uri 'none'">
<title>Plugin simulator · Open Bot</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#10151f;color:#edf2fa;font:14px/1.5 system-ui;color-scheme:dark}
header,.row,section{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,section,aside{background:#171e2b;padding:16px;border:1px solid #303b50}
header{padding:14px 22px}h1,h2,p{margin:0}h1{font-size:18px}h2{font-size:15px}
small,label,p{color:#bdc8da;font-size:13px}code{overflow-wrap:anywhere;color:#89e4ce}#watch,.row button{margin-left:auto}
main{display:grid;grid-template-columns:minmax(0,1fr) 330px;gap:14px;padding:14px}
section{grid-column:1/-1;border-radius:12px;align-items:end}label{flex:1 1 120px;display:grid;gap:4px}
button,select{font:inherit;min-width:0;color:#f0f5ff;background:#232e41;border:1px solid #52617a;padding:8px 10px;border-radius:7px;cursor:pointer;min-height:40px}
button:hover,select:hover{border-color:#89e4ce}#reload{background:#89e4ce;color:#102920;font-weight:650}
:focus-visible{outline:3px solid #ffce7a;outline-offset:2px}
article,aside{min-width:0;border-radius:12px;height:max(470px,calc(100dvh - 200px));overflow:auto}
article{background:radial-gradient(#39465c 1px,transparent 1px) 0 0/16px 16px}
iframe{display:block;margin:auto;width:100%;height:100%;border:0;background:white;border-radius:10px}iframe[inert]{opacity:.55}
aside{display:flex;flex-direction:column;gap:12px}fieldset{border:0;padding:0;margin:0;min-width:0;display:grid;gap:8px}
legend{font-weight:650;padding:0 0 8px}fieldset label{grid-template-columns:1fr 55%;align-items:center}
#events{overflow:auto;flex:1;overflow-wrap:anywhere;font:12px/1.6 ui-monospace,monospace}#events:empty:before{content:'Waiting for events…'}
details{border-top:1px solid #354259}summary{cursor:pointer;padding:9px 3px;color:#a9d6ff}pre{white-space:pre-wrap;margin:0 0 12px}
@media(max-width:850px){main{grid-template-columns:minmax(0,1fr);padding:8px}article{height:60dvh;min-height:360px}aside{height:540px}section{gap:8px;padding:12px}}
</style></head><body>
<header><h1>Open Bot · Plugin simulator</h1><code id="identity"></code><small id="watch" role="status">${frozen ? 'Frozen build' : 'Starting watch…'}</small></header>
<main><section aria-label="Preview controls">
<label>Mock thread<select id="thread"><option value="dev-a" data-persona="assistant">Launch plan</option><option value="dev-b" data-persona="designer">Design review</option><option value="">No thread</option></select></label>
<label>Plugin theme<select id="theme"><option value="light">Light</option><option value="dark">Dark</option></select></label>
<label>Viewport<select id="viewport"><option value="100%">Fit available</option><option value="390px">Phone · 390 px</option><option value="768px">Tablet · 768 px</option><option value="1280px">Desktop · 1280 px</option><option value="pane" disabled>Plugin width</option></select></label>
<small role="status" id="state"></small><button id="pause">Suspend</button><button id="reload">Reload frame</button></section>
<article aria-label="Sandbox preview"><iframe sandbox="allow-scripts" credentialless referrerpolicy="no-referrer" title="Local plugin preview"></iframe></article>
<aside aria-label="Simulator tools"><fieldset><legend>Simulated permissions</legend>
<label>Agent request<select id="agent"><option value="deny">Deny</option><option value="sent">Mock sent</option><option value="queued">Mock queued</option></select></label>
<label>Storage<select id="storage"><option value="allow">In memory</option><option value="deny">Deny</option></select></label>
<label>Database<select id="database" ${hasDatabase ? '' : 'disabled'}><option value="allow">${hasDatabase ? 'Disposable' : 'Not declared'}</option><option value="deny">Deny</option></select></label>
<p>Local data only. Agent requests return a receipt without sending a message.</p></fieldset>
<div class="row"><h2>Bridge events</h2><button id="clear">Clear</button></div>
<small>Latest 100 · ← from frame · → to frame</small><div tabindex="0" role="region" aria-label="Event inspector" id="events"></div></aside></main>
<script>(${host.toString()})(${config})</script></body></html>`
}
