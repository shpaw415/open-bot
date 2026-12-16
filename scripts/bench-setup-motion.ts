// bun scripts/bench-setup-motion.ts — compare on the same host. Chrome's CPU
// slowdown and software rendering approximate contention, not a physical phone.
import assert from "node:assert/strict"
import { rm } from "node:fs/promises"
import { launchBrowser } from "./bench-browser"

const web = `${import.meta.dir}/../apps/web`
const build = await Bun.build({
  entrypoints: [`${web}/src/main.tsx`], target: "browser", minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "wizard", setup(builder) {
    builder.onLoad({ filter: /\/src\/main\.tsx$/ }, () => ({ loader: "tsx", contents: `
      import {createRoot} from 'react-dom/client'
      import './app.css'
      import {SetupWizard} from './Setup'
      createRoot(document.getElementById('root')).render(<SetupWizard landingSize={320}
        me={{id:'fixture',role:'admin',language:'en',setup:{required:true,skipped:[]}}}
        onExit={()=>{}} />)
    ` }))
  } }],
})
if (!build.success) throw new AggregateError(build.logs)
const assets = new Map(build.outputs.map(o => [o.path.replace(/^\./, ""), o]))
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  const path = new URL(req.url).pathname
  if (path === "/") return new Response(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <link rel="stylesheet" href="/main.css"><div id="root"></div><script type="module" src="/main.js"></script>`,
    { headers: { "Content-Type": "text/html" } })
  if (path === "/api/desktop/start") return Response.json({})
  if (path === "/logo-mark.png" || path === "/favicon.ico") return new Response(Bun.file(`${web}/public${path}`))
  return new Response(assets.get(path) ?? null, { status: assets.has(path) ? 200 : 404 })
} })

// Count actual canvas redraws as well as browser callbacks: an idle or
// accidentally stopped animation would otherwise look like a perfect run.
function sample() {
  const frames: number[] = [], silk: number[] = [], orb: number[] = []
  const proto = CanvasRenderingContext2D.prototype
  const clear = proto.clearRect
  proto.clearRect = function (...args) {
    if (this.canvas.isConnected) (this.canvas.className === "laya-silk" ? silk : orb).push(performance.now())
    clear.apply(this, args)
  }
  const tick = (now: number) => {
    frames.push(now)
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  Object.assign(window, { framesLog: { frames, silk, orb } })
}

function summarize(times: number[]) {
  assert(times.length > 1, "animation did not run")
  const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b)
  return {
    hz: +(1000 * gaps.length / (times.at(-1)! - times[0])).toFixed(1),
    p95ms: +gaps[Math.ceil(gaps.length * .95) - 1].toFixed(1),
    over40ms: gaps.filter(t => t > 40).length,
  }
}

try {
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    const browser = await launchBrowser({ width, height, dpr: 2 })
    const { send, evaluate } = browser
    try {
      const cpu = Number(process.env.CPU ?? 6), cores = Number(process.env.CORES ?? 4)
      assert(!(await send("Emulation.setCPUThrottlingRate", { rate: cpu })).error)
      assert(!(await send("Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: cores })).error)
      await send("Performance.enable")
      const taskTime = async () => (await send("Performance.getMetrics")).result.metrics
        .find((m: { name: string }) => m.name === "TaskDuration").value
      await send("Page.navigate", { url: server.url.href })
      for (let i = 0; i < 80 && !await evaluate(`!!document.querySelector('[data-guide=Laya]')`); i++) await Bun.sleep(100)
      assert(await evaluate(`!!document.querySelector('.laya-traveler canvas')`))
      if (process.env.SHOTS) {
        await Bun.sleep(1700)
        const { result } = await send("Page.captureScreenshot", { format: "png" })
        await Bun.write(`${process.env.SHOTS}-welcome-${width}.png`, Buffer.from(result.data, "base64"))
      }
      await evaluate(`(${sample.toString()})()`)
      const start = await taskTime()
      for (const selector of ["[data-guide=Laya]", "button[lang=en]"]) {
        await Bun.sleep(1500)
        await evaluate(`document.querySelector('${selector}').click()`)
      }
      await Bun.sleep(2000)
      const busyMs = Math.round(1000 * (await taskTime() - start))
      assert(await evaluate(`!!document.querySelector('[data-variant=female]')`))
      const { frames, silk, orb } = await evaluate("framesLog")
      console.log({ width, cpu, cores, busyMs, callbacks: summarize(frames), silk: summarize(silk), orb: summarize(orb) })
      // Visit the name step, then simulate Chrome reclaiming both drawing
      // buffers in the background without changing their CSS dimensions.
      for (const selector of [".laya-tools button:last-child", ".laya-copy .ly-primary", ".laya-copy .ly-link"]) {
        await evaluate(`document.querySelector('${selector}').click()`)
        await Bun.sleep(150)
      }
      assert(await evaluate(`!!document.querySelector('form input')`))
      const viewport = (h: number) => send("Emulation.setDeviceMetricsOverride", {
        width, height: h, mobile: width < 900, deviceScaleFactor: 2,
      })
      await viewport(430)
      await Bun.sleep(350)
      const away = await send("Target.createTarget", { url: "about:blank" })
      assert(away.result?.targetId)
      assert(!(await send("Page.setWebLifecycleState", { state: "frozen" })).error)
      assert(await evaluate("document.hidden"))
      await evaluate(`document.querySelectorAll('canvas').forEach(c => c.getContext('2d').reset())`)
      await viewport(height)
      assert(!(await send("Page.setWebLifecycleState", { state: "active" })).error)
      await send("Page.bringToFront")
      await send("Target.closeTarget", { targetId: away.result.targetId })
      assert(await evaluate("!document.hidden"), "did not return to wizard")
      await Bun.sleep(500)
      const checkCenter = async () => {
        const offsets = await evaluate(`Array.from(document.querySelectorAll('canvas'), c => {
          const ctx = c.getContext('2d'), m = ctx.getTransform(), r = c.getBoundingClientRect()
          const a = document.querySelector('.laya-anchor').getBoundingClientRect()
          const y = a.top + a.height/2
          const cx = r.left + r.width * m.a * c.clientWidth / (2*c.width)
          const cy = r.top + r.height * m.d * (c.matches('.laya-silk') ? y : c.clientHeight/2) / c.height
          return [cx - innerWidth/2, cy - y]
        })`)
        assert.equal(offsets.length, 2)
        assert(offsets.flat().every((v: number) => Math.abs(v) < 2), `off center (CSS px): ${JSON.stringify(offsets)}`)
      }
      if (process.env.SHOTS) {
        const { result } = await send("Page.captureScreenshot", { format: "png" })
        await Bun.write(`${process.env.SHOTS}-${width}.png`, Buffer.from(result.data, "base64"))
      }
      await checkCenter()
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
      await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
      const counts = "[framesLog.silk.length,framesLog.orb.length]"
      const still = await evaluate(counts)
      await Bun.sleep(400)
      assert.deepEqual(await evaluate(counts), still, "motion continued with reduced motion enabled")
      await evaluate(`document.querySelectorAll('canvas').forEach(c => {
        c.getContext('2d').reset()
        c.dispatchEvent(new Event('contextrestored'))
      })`)
      await checkCenter()
      assert((await evaluate(counts)).every((n: number, i: number) => n > still[i]), "static canvases were not repainted")
      assert(!browser.takeEvents().some(e => e.method === "Runtime.exceptionThrown"))
    } finally {
      browser.close()
      browser.proc.kill()
      await browser.proc.exited
      await rm(browser.profile, { recursive: true, force: true, maxRetries: 3 })
    }
  }
} finally {
  server.stop(true)
}
