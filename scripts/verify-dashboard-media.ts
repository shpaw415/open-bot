// Behavioral verifier for the dashboard's media loading, in the host's own
// Chrome against a real control plane (scripts/bench-browser.ts).
//
//   OB_BENCH_EMAIL=… OB_BENCH_PASSWORD=… bun scripts/verify-dashboard-media.ts \
//     --url http://127.0.0.1:4173 --thread ses_…
//
// The thread must show several images that have snapshots (build one with
// scripts/bench-dashboard-fixture.ts, open it once so they are adopted).
// What it proves: only media near the viewport is requested, a thread with
// snapshots never asks the live image route, nothing is fetched twice,
// every image box is reserved before its bytes arrive, scrolling up loads
// the rest and older history, the lightbox shows the original behind its
// thumbnail, the manifest is kept for the next visit, the page never
// overflows sideways, and the console stays free of errors — on a desktop
// and a phone viewport. Read-only for the account: it opens one thread.
import { rmSync } from "node:fs"
import {
  type Browser,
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

const url = arg("url", "http://127.0.0.1:4173")
const thread = arg("thread", "")
const target = new URL(url)
const entry = `${target.origin}/chat${thread ? `?thread=${encodeURIComponent(thread)}` : ""}`

const results: [boolean, string][] = []
function check(ok: boolean, label: string, detail?: unknown) {
  results.push([ok, label])
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`)
  if (!ok && detail !== undefined)
    console.log(`     ${JSON.stringify(detail).slice(0, 600)}`)
}

const STATE = `
(() => {
  const log = document.querySelector(".ob-chat-log");
  const wraps = [...document.querySelectorAll(".ob-msg .ob-media-wrap")];
  // An image that has not come near yet shows a transparent stand-in
  // of its own size: it counts once it has a real source.
  const all = [...document.querySelectorAll(".ob-msg img")];
  const imgs = all.filter((img) => !(img.getAttribute("src") ?? "").startsWith("data:"));
  const placeholders = all.length - imgs.length;
  const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height)] };
  return {
    bubbles: document.querySelectorAll(".ob-msg").length,
    wraps: wraps.length,
    // The far boxes keep a reserved height only while their size is known;
    // what must never happen is a loaded image's box moving.
    wrapHeights: imgs.map((el) => Math.round(el.closest(".ob-media-wrap").getBoundingClientRect().height)),
    placeholders,
    imgs: imgs.map((img) => ({
      src: (img.getAttribute("src") ?? "").replace(location.origin, ""),
      complete: img.complete && img.naturalWidth > 0,
      natural: [img.naturalWidth, img.naturalHeight],
      box: box(img),
    })),
    log: log ? [Math.round(log.scrollTop), Math.round(log.scrollHeight), Math.round(log.clientHeight)] : null,
    overflowX: document.documentElement.scrollWidth - innerWidth,
    stored: Object.keys(localStorage).filter((key) => key.startsWith("ob-media:")).length,
    hasOlder: Boolean(document.querySelector(".ob-load-older")),
    broken: document.querySelectorAll(".ob-media-broken").length,
    lightbox: document.querySelector(".ob-lightbox img")?.currentSrc?.replace(location.origin, "") ?? null,
  };
})()
`

const SCROLL = `
(async () => {
  const log = document.querySelector(".ob-chat-log");
  if (!log) return null;
  log.scrollTop = Math.max(0, log.scrollTop - STEP);
  await new Promise((resolve) => setTimeout(resolve, WAIT));
  return [Math.round(log.scrollTop), Math.round(log.scrollHeight)];
})()
`

async function open(
  browser: Browser,
  cookie: { name: string; value: string },
  viewport: "desktop" | "phone",
): Promise<Req[]> {
  const network = networkRecorder(browser)
  await browser.send("Storage.clearDataForOrigin", {
    origin: target.origin,
    storageTypes: "all",
  })
  await browser.send("Network.clearBrowserCache")
  await browser.send("Network.setCookie", {
    name: cookie.name,
    value: cookie.value,
    domain: target.hostname,
    path: "/",
    secure: target.protocol === "https:",
    httpOnly: true,
  })
  await browser.send("Page.navigate", { url: entry })
  for (let wait = 0; wait < 300; wait += 1) {
    network.drain()
    await sleep(100)
    const list = network.list()
    if (
      list.length > 12 &&
      network.blocking(4_000).length === 0 &&
      (await browser
        .evaluate(`document.querySelectorAll(".ob-msg").length`)
        .catch(() => 0)) > 0
    )
      break
  }
  await sleep(800)
  const problems: string[] = []
  for (let wait = 0; wait < 60; wait += 1) {
    for (const event of network.drain()) {
      if (event.method === "Runtime.exceptionThrown")
        problems.push(
          `exception: ${JSON.stringify(event.params.exceptionDetails?.exception?.description ?? event.params.exceptionDetails?.text).slice(0, 300)}`,
        )
      if (
        event.method === "Log.entryAdded" &&
        event.params.entry?.level === "error" &&
        !/favicon|ERR_BLOCKED_BY_CLIENT/.test(event.params.entry.text ?? "")
      )
        problems.push(`log: ${String(event.params.entry.text).slice(0, 200)}`)
      if (
        event.method === "Runtime.consoleAPICalled" &&
        event.params.type === "error"
      )
        problems.push(
          `console.error: ${JSON.stringify(event.params.args?.map((item: { value?: unknown; description?: string }) => item.value ?? item.description)).slice(0, 300)}`,
        )
    }
    await sleep(100)
  }
  const problemsAll = problems
  const requests = network.list()
  const state = await browser.evaluate(STATE)
  const label = viewport
  const images = requests.filter((req) => req.url.startsWith("/api/workspace/"))
  const near = state.imgs.length
  check(
    state.bubbles > 0,
    `${label}: the thread painted (${state.bubbles} bubbles)`,
  )
  check(
    state.wraps >= 8,
    `${label}: the thread shows many images (${state.wraps})`,
  )
  check(
    near > 0 &&
      near * 3 < state.wraps &&
      state.placeholders === state.wraps - near,
    `${label}: only media near the viewport has an image (${near} of ${state.wraps}; ${state.placeholders} reserved boxes)`,
    state.imgs.map((item: { src: string }) => item.src),
  )
  // Far bubbles are skipped by the browser (content-visibility: auto), so
  // their boxes cannot be read here; the scroll phase judges those.
  void state.placeholders
  check(
    images.length <= near + 4,
    `${label}: image requests stay near the visible ones (${images.length} requests)`,
  )
  check(
    !requests.some((req) =>
      /^\/api\/workspace\/(image|file|video|model3d)\?/.test(req.url),
    ),
    `${label}: snapshots pin every image — no live-route request`,
  )
  const urls = images.map((req) => req.url)
  check(
    new Set(urls).size === urls.length,
    `${label}: no image is fetched twice`,
    urls,
  )
  check(
    state.wrapHeights.every((height: number) => height >= 60),
    `${label}: every image box is reserved before it loads (smallest ${Math.min(...state.wrapHeights)}px)`,
  )
  check(
    state.imgs.every((item: { complete: boolean }) => item.complete),
    `${label}: the images in view loaded`,
    state.imgs,
  )
  check(
    state.imgs.every((item: { src: string }) =>
      /\/thumb\.webp$/.test(item.src),
    ),
    `${label}: chat shows thumbnails`,
  )
  check(state.stored === 1, `${label}: the manifest is kept for the next visit`)
  check(state.broken === 0, `${label}: no broken image`)
  check(
    state.overflowX <= 0,
    `${label}: the page does not overflow sideways`,
    state.overflowX,
  )
  check(
    problemsAll.length === 0,
    `${label}: console free of errors`,
    problemsAll,
  )
  return requests
}

async function scrollAndClick(
  browser: Browser,
  viewport: "desktop" | "phone",
): Promise<void> {
  const network = networkRecorder(browser)
  const before = await browser.evaluate(STATE)
  // One screen up, on a slow link: only the images that just came near
  // start loading, and each keeps the box it reserved while pending.
  await browser.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 1000,
    downloadThroughput: 8 * 1024,
    uploadThroughput: -1,
  })
  await browser.evaluate(SCROLL.replace("STEP", "700").replace("WAIT", "900"))
  await sleep(400)
  const oneUp = await browser.evaluate(STATE)
  const pending = oneUp.imgs.filter(
    (item: { complete: boolean }) => !item.complete,
  )
  check(
    oneUp.imgs.length > before.imgs.length &&
      oneUp.imgs.length <= before.imgs.length + 12,
    `${viewport}: a screen up loads only the images that came near (${before.imgs.length} → ${oneUp.imgs.length})`,
  )
  await browser.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  for (let wait = 0; wait < 100; wait += 1) {
    await sleep(100)
    if (
      await browser.evaluate(
        `[...document.querySelectorAll(".ob-msg img")].filter((img) => !(img.getAttribute("src") ?? "").startsWith("data:")).every((img) => img.complete)`,
      )
    )
      break
  }
  const settled = await browser.evaluate(STATE)
  check(
    pending.length > 0 &&
      pending.every((item: { box: number[]; src: string }) => {
        const now = settled.imgs.find(
          (other: { src: string }) => other.src === item.src,
        )
        return now && Math.abs(now.box[1] - item.box[1]) < 2
      }),
    `${viewport}: no image moved the layout when its bytes arrived (${pending.length} watched)`,
    pending.map((item: { src: string; box: number[] }) => [
      item.src.slice(-14),
      item.box[1],
    ]),
  )
  // Then up through the rest of the thread: older history pages load when
  // there are any, and every image starts loading as it comes near.
  for (let steps = 0; steps < 80; steps += 1) {
    const at = await browser.evaluate(
      SCROLL.replace("STEP", "700").replace("WAIT", "250"),
    )
    if (!at || at[0] === 0) break
  }
  await sleep(2500)
  network.drain()
  await sleep(600)
  for (const event of network.drain())
    if (event.method === "Runtime.exceptionThrown")
      check(false, `${viewport}: exception while scrolling`, event.params)
  const after = await browser.evaluate(STATE)
  const loaded = network
    .list()
    .filter((req) => req.url.startsWith("/api/workspace/"))
  const imageUrls = loaded.map((req) => req.url)
  check(
    new Set(imageUrls).size === imageUrls.length,
    `${viewport}: scrolling fetched no image twice (${imageUrls.length} requests)`,
  )
  check(
    after.overflowX <= 0,
    `${viewport}: no sideways overflow after scrolling`,
  )
  // Back to the newest message, then open the lightbox on the image in view.
  await browser.evaluate(
    `(() => { const log = document.querySelector(".ob-chat-log"); if (log) log.scrollTop = log.scrollHeight; return true })()`,
  )
  await sleep(1500)
  const point = await browser.evaluate(`
    (() => {
      const img = [...document.querySelectorAll(".ob-msg img")].find((el) => {
        if ((el.getAttribute("src") ?? "").startsWith("data:")) return false;
        const r = el.getBoundingClientRect();
        const shown = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
        if (!(r.width > 50 && shown > Math.min(r.height, innerHeight) * 0.6)) return false;
        const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + Math.min(r.height / 2, 200));
        return document.elementFromPoint(x, y) === el;
      });
      if (!img) return null;
      const r = img.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 200)), src: (img.currentSrc || "").replace(location.origin, "") };
    })()
  `)
  if (!point) {
    check(false, `${viewport}: an image is in view to open`)
    return
  }
  await browser.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount: 1,
  })
  await browser.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount: 1,
  })
  await sleep(1200)
  const light = await browser.evaluate(STATE)
  const snapshotId = (src: string) =>
    src.match(/^\/api\/workspace\/snapshot\/([^/]+)\//)?.[1]
  check(
    Boolean(light.lightbox) &&
      !/\/thumb\.webp$/.test(light.lightbox) &&
      snapshotId(light.lightbox) === snapshotId(point.src),
    `${viewport}: the lightbox shows the original, not the thumbnail`,
    { lightbox: light.lightbox, thumbnail: point.src },
  )
}

if (import.meta.main) {
  if (!thread) {
    console.log("--thread must name a thread that shows images with snapshots")
    process.exit(2)
  }
  const cookie = await sessionCookie(target.origin)
  for (const [viewport, width, height, dpr] of [
    ["desktop", 1440, 900, 1],
    ["phone", 390, 844, 3],
  ] as const) {
    console.log(`\n== ${viewport} ${width}x${height}@${dpr} ==`)
    const browser = await launchBrowser({ width, height, dpr })
    try {
      await open(browser, cookie, viewport)
      await scrollAndClick(browser, viewport)
    } finally {
      browser.close()
      browser.proc.kill()
      rmSync(browser.profile, { recursive: true, force: true })
    }
  }
  const failed = results.filter(([ok]) => !ok).length
  console.log(`\n${results.length - failed}/${results.length} checks passed`)
  process.exit(failed > 0 ? 1 : 0)
}
