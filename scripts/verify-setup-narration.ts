// bun scripts/verify-setup-narration.ts — local Chrome, no account or control server.
import { mkdtemp, rm } from "node:fs/promises"
import { resolve } from "node:path"

const web = resolve(import.meta.dir, "../apps/web")
const chrome = Bun.which("google-chrome") ?? Bun.which("chromium")
if (!chrome) throw new Error("Install Chrome or Chromium first")

// Runs inside the fixed-width frame. Observe native media, leaving play(),
// timeupdate, decoding, cross-cue cleanup and the Web Audio graph intact.
async function exercise(lang: string, exit: () => boolean) {
  const failures: string[] = []
  const log: string[] = []
  const tracks: HTMLAudioElement[] = []
  const play = HTMLMediaElement.prototype.play
  HTMLMediaElement.prototype.play = function () {
    if (this instanceof HTMLAudioElement) tracks.push(this)
    return play.call(this)
  }
  const get = (s: string) => document.querySelector<HTMLElement>(s)
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  async function wait(label: string, test: () => unknown) {
    const until = performance.now() + 8000
    while (!test()) {
      if (performance.now() > until) throw Error(`timeout: ${label}; ${document.body.innerText.slice(0, 240)}`)
      await sleep(40)
    }
  }
  async function click(selector: string) {
    await wait(selector, () => get(selector)?.matches(':enabled'))
    const button = get(selector)!
    button.scrollIntoView({block: 'center'})
    button.click()
  }
  function layout(label: string) {
    for (const el of document.querySelectorAll('html,.laya-stage,.laya-scroll,.laya-copy,.laya-foot,.laya-bar,h1,p.ly-note')) {
      if (el.scrollWidth > el.clientWidth + 1) failures.push(`${label} ${el.className || el.tagName} overflow ${el.scrollWidth}/${el.clientWidth}`)
    }
  }
  async function playing(cue: string) {
    const prefix = ['welcome','name','voice','skip-chat'].includes(cue) ? '/narration/laya/female' : '/first-login/Laya'
    const path = `${prefix}/${cue}-${lang}.mp3`
    await wait(path, () => {
      const a = tracks.at(-1)
      return a?.src.endsWith(path) && !a.paused && a.currentTime > .15 && get('[data-mood=speaking]')
    })
    const audio = tracks.at(-1)!
    if (tracks.some(a => a !== audio && !a.paused)) failures.push(`overlap at ${cue}`)
    layout(cue)
    log.push(cue)
    return audio
  }
  async function subtitles(cue: string, selector: string) {
    const audio = await playing(cue)
    const text = () => get(selector)?.innerText.trim() || ''
    await wait(`${cue} early`, () => audio.currentTime > .8)
    const early = text()
    audio.playbackRate = 2
    await wait(`${cue} late`, () => audio.currentTime >= audio.duration * .75)
    const late = text()
    layout(`${cue} late`)
    log.push(`${early} => ${late}`)
    if (!early || !late || early === late || audio.paused || tracks.at(-1) !== audio)
      failures.push(`${cue}: expected changing ${selector} during playback`)
  }
  try {
    await wait('welcome', () => get(`[data-stage=welcome][lang=${lang}]`))
    layout('ready')
    await click('[data-guide=Laya]')
    await click(`button[lang=${lang}]`)
    await click('[data-variant=female]')
    await playing('preview')
    await click('.laya-copy .ly-primary')
    await subtitles('welcome', '.laya-copy h1')
    await click('.laya-copy .ly-link')
    await playing('name')
    await click('form .ly-primary')
    await playing('profile')
    await click('[data-stage=profile] .ly-primary')
    for(const cue of ['occupation','interests','goals','familiarity','style','more']) {
      await playing(cue)
      await click('form .ly-primary')
    }
    await subtitles('choice', 'p.ly-note[data-narration]')
    const voice = '.laya-tools .ly-icon:last-child'
    await click(voice)
    await sleep(250)
    if (tracks.some(a => !a.paused) || get(voice)?.getAttribute('aria-pressed') !== 'false') failures.push('mute')
    await click(voice)
    await playing('choice')
    const later = '.laya-foot > button:last-child'
    await click(later)
    const skipped = await playing('skip-chat')
    skipped.playbackRate = 4
    await playing('voice')
    await click('.laya-copy .ly-choice:last-child') // Text only
    const count = tracks.length
    await click('.laya-copy .ly-primary')
    for (const stage of ['viking','language','mode','media','keys','personalize','finale']) {
      await wait(stage, () => get(`[data-stage=${stage}] p.ly-note`)?.innerText.trim())
      await sleep(300)
      if (tracks.length !== count || tracks.some(a => !a.paused) || get(voice)?.getAttribute('aria-pressed') !== 'false')
        failures.push(`${stage}: narration after opt-out`)
      layout(stage)
      log.push(`${stage} silent`)
      if (stage === 'finale') break
      await click(later)
    }
    await click('[data-stage=finale] .ly-primary + .ly-primary')
    await wait('offline exit', exit)
    log.push('exit')
  } catch (e) { failures.push(String(e), ...tracks.slice(-3).map(a=>`${a.src} ${a.currentTime} paused=${a.paused} mood=${get('.laya-stage')?.dataset.mood}`)) }
  await fetch('/result', {method:'POST', body:JSON.stringify({log, failures})})
}

const build = await Bun.build({
  entrypoints: [`${web}/src/main.tsx`], target: 'browser',
  define: {'process.env.NODE_ENV': '"production"'},
  plugins: [{name:'setup-only', setup(builder) {
    builder.onLoad({filter:/\/src\/main\.tsx$/}, () => ({loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client'
      import './app.css'
      import {SetupWizard} from './Setup'
      const language = location.search.slice(1)
      let done = false
      createRoot(document.getElementById('root')).render(<SetupWizard
        me={{id:'fixture',role:'admin',language,setup:{required:true,skipped:[]}}}
        onExit={(me,chat)=>{done = me.setup.completed && !chat}} />)
      ;(${exercise.toString()})(language, () => done)
    `}))
  }}],
})
if (!build.success) throw new AggregateError(build.logs)
const assets = new Map(build.outputs.map(o => [o.path.replace(/^\./,''),o]))

for (const lang of ['en','fr']) {
  const result = Promise.withResolvers<{log:string[],failures:string[]}>()
  const errors: string[] = []
  const steps: string[] = []
  let state: {step?:string, completed?:boolean, voiceMode?:string, skipped?:string[]} = {}
  const server = Bun.serve({hostname:'127.0.0.1', port:0, async fetch(req) {
    const path = new URL(req.url).pathname
    const html = (body:string) => new Response(`<!doctype html>${body}`, {headers:{
      'Content-Type':'text/html; charset=utf-8',
      'Content-Security-Policy':"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:",
    }})
    if (path === '/') return html(`<iframe width="390" height="844" src="/wizard?${lang}"></iframe>`)
    if (path === '/wizard') return html('<link rel="stylesheet" href="/main.css"><div id="root"></div><script type="module" src="/main.js"></script>')
    if (path === '/result') {
      result.resolve(await req.json())
      return new Response('ok')
    }
    if (path === '/api/setup/state' && req.method === 'PUT') {
      state = await req.json()
      steps.push(state.step!)
      return Response.json(state)
    }
    if (path === '/api/me') return Response.json({id:'fixture', language:lang, setup:state})
    if (path === '/api/keys') return Response.json({entries:[],team:{mode:'personal',lockModelPicker:false,lockWatchdog:false}})
    if (path === '/api/desktop/start') return Response.json({})
    const asset = assets.get(path)
    if (asset) return new Response(asset)
    if (/^\/(first-login\/|narration\/|laya\/|logo-mark.png|favicon.ico)/.test(path)) {
      const file = Bun.file(path.startsWith('/first-login/') ? `${web}/../../auditions${path}` : `${web}/public${path}`)
      if (await file.exists()) return new Response(file)
    }
    errors.push(`unexpected ${req.method} ${path}`)
    return new Response(null,{status:404})
  }})
  const dir = await mkdtemp('/tmp/opencode/setup-')
  const proc = Bun.spawn([chrome,'--headless','--disable-background-networking','--no-first-run',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--no-proxy-server',
    '--autoplay-policy=no-user-gesture-required','--mute-audio','--force-prefers-reduced-motion',
    `--user-data-dir=${dir}`,server.url.href], {stderr:'ignore'})
  const timer = setTimeout(() => result.reject(Error(`Chrome timeout: ${errors}`)), 50000)
  try {
    const {log, failures} = await result.promise
    console.log(lang, log.join(' | '), steps)
    if (steps.join() !== 'profile,chat,voice,viking,language,mode,media,keys,personalize,finale,finale' || !state.completed ||
        state.voiceMode !== 'off' || state.skipped?.join() !== 'chat,viking,language,mode,media,keys,personalize') errors.push('incorrect progress')
    errors.push(...failures)
    if (errors.length) { console.error(lang, errors); process.exitCode = 1 }
  } finally {
    clearTimeout(timer)
    proc.kill()
    await proc.exited
    server.stop(true)
    await rm(dir,{recursive:true,force:true,maxRetries:3})
  }
}
