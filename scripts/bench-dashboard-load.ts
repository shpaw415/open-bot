// Repeatable first-load benchmark for the dashboard, measured in the host's
// own Chrome over the DevTools protocol against a real control plane.
//
//   OB_BENCH_EMAIL=… OB_BENCH_PASSWORD=… bun scripts/bench-dashboard-load.ts \
//     --url https://open-bot.webcreas.com --thread ses_… [--mode cold|warm] [--runs 3]
//
// Prints one block per run (request count and bytes by kind, time to first
// bubble, time to network quiet, long tasks, how many chat images were in
// the viewport) and, with --out, writes the per-request log as JSON.
// `--mode warm` reloads the same profile once more (conversation cache and
// HTTP cache populated), `--timeline` prints every request with its start
// offset and initiator, `--viewport WxHxDPR` and `--latency/--down` emulate
// a device and a link. Credentials ride the environment, never argv.
// Read-only for the account it signs into: it opens one thread and fetches
// what the dashboard fetches. scripts/bench-dashboard-fixture.ts builds an
// image-heavy thread to measure.
import { rmSync, writeFileSync } from "node:fs"
import {
  type Browser,
  fmtKb,
  groupOf,
  isImage,
  launchBrowser,
  networkRecorder,
  type Req,
  sessionCookie,
  sleep,
} from "./bench-browser"

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback as string
  return process.argv[index + 1] ?? (fallback as string)
}

const flag = (name: string) => process.argv.includes(`--${name}`)

const url = arg("url", "http://127.0.0.1:3005")
const runs = Number(arg("runs", "3"))
const mode = arg("mode", "cold") as "cold" | "warm"
const thread = arg("thread", "")
const out = arg("out", "")
const settleMs = Number(arg("settle", "4000"))
const timeoutMs = Number(arg("timeout", "150000"))
const latencyMs = Number(arg("latency", "0"))
const downKbps = Number(arg("down", "0"))
const [width, height, dpr] = arg("viewport", "1440x900x1")
  .split("x")
  .map(Number)

const target = new URL(url)
const entry = `${target.origin}/chat${thread ? `?thread=${encodeURIComponent(thread)}` : ""}`

const INSPECT = `
(() => {
  const b = window.__obBench || {};
  const nav = performance.getEntriesByType("navigation")[0] || {};
  // An image not yet come near shows a transparent stand-in: only a real
  // source counts as requested.
  const images = [...document.querySelectorAll(".ob-msg img")]
    .filter((img) => !(img.getAttribute("src") ?? "").startsWith("data:"))
    .map((img) => {
      const r = img.getBoundingClientRect();
      return {
        inView: r.width > 0 && r.top < innerHeight && r.bottom > 0,
        complete: img.complete && img.naturalWidth > 0,
        natural: [img.naturalWidth, img.naturalHeight],
        src: (img.currentSrc || img.src || "").replace(location.origin, "").slice(0, 120),
      };
    });
  const long = b.longtasks || [];
  return {
    lcp: b.lcp || 0,
    firstBubble: b.firstBubble || 0,
    firstThread: b.firstThread || 0,
    bubbles: (b.bubbles || []).slice(-6),
    threadRows: (b.threads || []).slice(-1)[0]?.[1] ?? 0,
    longtasks: { count: long.length, total: long.reduce((s, e) => s + e[1], 0), max: Math.max(0, ...long.map((e) => e[1])) },
    frames: b.frames || 0,
    domNodes: document.querySelectorAll("*").length,
    dcl: nav.domContentLoadedEventEnd || 0,
    heap: performance.memory ? performance.memory.usedJSHeapSize : 0,
    path: location.pathname + location.search,
    images,
  };
})()
`

type Run = {
  label: string
  requests: Req[]
  page: any
  origin: number
  lastEnd: number
  /** Script loads the page session never reported as finished. */
  unreported: string[]
  /** True when the deadline, not network quiet, ended the measure. */
  timedOut: boolean
}

async function measure(
  browser: Browser,
  cookie: { name: string; value: string },
  label: string,
  options: { reload: boolean },
): Promise<Run> {
  const network = networkRecorder(browser)
  if (!options.reload) {
    await browser.send("Storage.clearDataForOrigin", {
      origin: target.origin,
      storageTypes: "all",
    })
    await browser.send("Network.clearBrowserCache")
  }
  await browser.send("Network.setCookie", {
    name: cookie.name,
    value: cookie.value,
    domain: target.hostname,
    path: "/",
    secure: target.protocol === "https:",
    httpOnly: true,
  })
  const before = performance.now()
  if (options.reload) await browser.send("Page.reload", { ignoreCache: false })
  else await browser.send("Page.navigate", { url: entry })
  let lastChange = performance.now()
  let lastActivity = 0
  let sawTraffic = false
  let seen = 0
  let timedOut = true
  while (true) {
    const rest = network.drain()
    const list = network.list()
    const settled = list.filter((req) => req.end || req.failed).length
    const activity = network.lastActivity()
    if (
      rest.length ||
      list.length + settled > seen ||
      activity !== lastActivity
    ) {
      seen = list.length + settled
      lastChange = performance.now()
      lastActivity = activity
      sawTraffic = true
    }
    await sleep(100)
    const current = network.list()
    // Quiet is an empty network for `settleMs`: nothing started, finished or
    // received bytes, and nothing still in flight that is not a script load
    // gone silent (see networkRecorder.blocking).
    if (
      sawTraffic &&
      performance.now() - lastChange >= settleMs &&
      current.some((req) => req.type === "Document") &&
      network.blocking(settleMs).length === 0
    ) {
      timedOut = false
      break
    }
    if (performance.now() - before > timeoutMs) break
  }
  const list = network.list()
  const document = list.find((req) => req.type === "Document")
  const origin = document
    ? document.start
    : Math.min(...list.map((req) => req.start))
  return {
    label,
    requests: list,
    page: await browser.evaluate(INSPECT),
    origin,
    lastEnd: Math.max(...list.map((req) => req.end || req.start)),
    unreported: network.unreported().map((req) => req.url),
    timedOut,
  }
}

export function printRun(run: Run) {
  const at = (ms?: number) =>
    ms ? `${((ms - run.origin) / 1000).toFixed(2)}s` : "—"
  const pageAt = (ms?: number) => (ms ? at(run.origin + ms) : "—")
  const groups = new Map<
    string,
    {
      count: number
      bytes: number
      lastEnd: number
      statuses: Set<number>
      starts: number[]
    }
  >()
  for (const req of run.requests) {
    const group = groupOf(req.url.split("?")[0] as string)
    const bucket = groups.get(group) ?? {
      count: 0,
      bytes: 0,
      lastEnd: 0,
      statuses: new Set<number>(),
      starts: [],
    }
    bucket.count += 1
    bucket.bytes += req.bytes
    bucket.lastEnd = Math.max(bucket.lastEnd, req.end || req.start)
    bucket.starts.push(req.start - run.origin)
    if (req.status) bucket.statuses.add(req.status)
    groups.set(group, bucket)
  }
  const images = run.requests.filter(isImage)
  const page = run.page
  const imgs: any[] = page.images ?? []
  const long = page.longtasks
  console.log(`\n== ${run.label} · ${page.path} ==`)
  console.log(
    `requests ${run.requests.length} (images ${images.length}) · transfer ${fmtKb(run.requests.reduce((s, r) => s + r.bytes, 0))} (images ${fmtKb(images.reduce((s, r) => s + r.bytes, 0))}) · cached ${run.requests.filter((r) => r.fromCache).length} · ${run.requests[0]?.protocol ?? "?"}`,
  )
  console.log(
    `first bubble ${pageAt(page.firstBubble)} · last bubble ${pageAt(page.bubbles.at(-1)?.[0])} (${page.bubbles.at(-1)?.[1] ?? 0} bubbles) · thread rows ${pageAt(page.firstThread)} (${page.threadRows}) · last request ${at(run.lastEnd)} · LCP ${pageAt(page.lcp)}`,
  )
  console.log(
    `long tasks ${long.count} (${Math.round(long.total)} ms blocked, max ${Math.round(long.max)} ms) · frames ${page.frames} · DOM ${page.domNodes} · heap ${fmtKb(page.heap)}`,
  )
  console.log(
    `img elements ${imgs.length}: ${imgs.filter((i) => i.inView).length} in viewport · ${imgs.filter((i) => i.complete).length} loaded · sizes ${[...new Set(imgs.filter((i) => i.complete).map((i) => i.natural.join("x")))].slice(0, 4).join(", ") || "—"}`,
  )
  if (run.timedOut)
    console.log(
      `note: the network never went quiet within ${timeoutMs / 1000}s — these are the numbers at the deadline`,
    )
  if (run.unreported.length)
    console.log(
      `note: ${run.unreported.length} script load(s) the page session never reported as finished (not counted in transfer): ${run.unreported.join(", ")}`,
    )
  for (const [group, bucket] of [...groups.entries()].sort(
    (a, b) => b[1].bytes - a[1].bytes,
  )) {
    const starts = bucket.starts
      .sort((a, b) => a - b)
      .map((ms) => (ms / 1000).toFixed(1))
    console.log(
      `  ${String(bucket.count).padStart(3)}× ${group.slice(0, 52).padEnd(52)} ${fmtKb(bucket.bytes).padStart(9)}  done ${at(bucket.lastEnd).padStart(7)}  ${[...bucket.statuses].join("/")}  at ${starts.slice(0, 9).join(" ")}${starts.length > 9 ? " …" : ""}`,
    )
  }
}

if (import.meta.main) {
  if (!target.protocol.startsWith("http")) {
    console.log("--url must be an http(s) origin")
    process.exit(2)
  }
  const cookie = await sessionCookie(target.origin)
  // The desktop's wake is a separate cost: wait until it runs so the runs
  // measure the dashboard, not a container boot.
  for (let wait = 0; wait < 90; wait += 1) {
    const status = (await (
      await fetch(`${target.origin}/api/desktop`, {
        headers: { cookie: `${cookie.name}=${cookie.value}` },
      })
    )
      .json()
      .catch(() => null)) as { phase?: string } | null
    if (status?.phase === "running") break
    if (wait === 0)
      console.log(
        `desktop ${status?.phase ?? "unreachable"}: waiting for it to run`,
      )
    await sleep(2000)
  }
  const saved: { label: string; page: unknown; requests: Req[] }[] = []
  const runsDone: Run[] = []
  for (let index = 1; index <= runs; index += 1) {
    const browser = await launchBrowser({
      width,
      height,
      dpr,
      latencyMs,
      downKbps,
    })
    try {
      const cold = await measure(
        browser,
        cookie,
        `run ${index} cold first visit`,
        { reload: false },
      )
      printRun(cold)
      runsDone.push(cold)
      saved.push({
        label: cold.label,
        page: cold.page,
        requests: cold.requests,
      })
      if (mode === "warm") {
        const warm = await measure(
          browser,
          cookie,
          `run ${index} warm reload`,
          {
            reload: true,
          },
        )
        printRun(warm)
        runsDone.push(warm)
        saved.push({
          label: warm.label,
          page: warm.page,
          requests: warm.requests,
        })
      }
    } finally {
      browser.close()
      browser.proc.kill()
      rmSync(browser.profile, { recursive: true, force: true })
    }
  }
  if (flag("timeline"))
    for (const run of runsDone) {
      console.log(`\n-- timeline ${run.label} --`)
      for (const req of [...run.requests].sort((a, b) => a.start - b.start))
        if (!isImage(req) || flag("timeline-images"))
          console.log(
            `${((req.start - run.origin) / 1000).toFixed(2).padStart(6)}s +${(((req.end || req.start) - req.start) / 1000).toFixed(2).padStart(5)}s ${String(req.status).padEnd(4)} ${fmtKb(req.bytes).padStart(8)} ${req.frame.slice(0, 6)} ${req.url.slice(0, 70).padEnd(70)} ${req.initiator}${req.fromCache ? " (cache)" : ""}`,
          )
    }
  if (out) {
    writeFileSync(out, JSON.stringify(saved, null, 2))
    console.log(`\nwrote ${out}`)
  }
}
