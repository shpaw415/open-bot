import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  openSocket,
  listPageTargets,
  evaluate,
  fetchBrowserEpoch,
} from "../apps/control/src/nav/cdp"
import { requestMedia, syncMedia } from "../apps/control/src/nav/media"
import { rewritePreviewHtml } from "../apps/control/src/preview"
import { pluginFrameBridge } from "../apps/control/src/plugin-frame-bridge"
import assert from "node:assert/strict"

const profile = mkdtempSync(join(tmpdir(), "ob-theme-"))
const prefix = "/api/pages/_frame/fixture"
const tool = `${prefix}/tools/demo`
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname
    console.log(req.method, path, req.headers.get("x-open-bot-thread"))
    if (path === "/")
      return new Response(
        `<style>body{color:black}@media(prefers-color-scheme:dark){body{color:white}}</style><script>onmessage=e=>{if(e.data==='nested-ok')document.title=e.data}</script><iframe sandbox="allow-scripts" src="${tool}/ui?obthread=ses_test"></iframe>`,
        { headers: { "content-type": "text/html" } },
      )
    if (path === `${tool}/ui`)
      return new Response(
        rewritePreviewHtml(
          `<head></head><script>fetch('api').then(r=>r.text()).then(t=>parent.postMessage(t,'*'))</script>`,
          prefix,
          true,
          pluginFrameBridge({ db: false }),
          true,
        ),
        { headers: { "content-type": "text/html" } },
      )
    const ok =
      path === `${tool}/api` &&
      req.headers.get("x-open-bot-thread") === "ses_test"
    return new Response(ok ? "nested-ok" : "missing", {
      headers: {
        "access-control-allow-origin": "null",
        "access-control-allow-credentials": "true",
        "access-control-allow-headers":
          req.headers.get("access-control-request-headers") ?? "",
      },
    })
  },
})
const proc = Bun.spawn(
  [
    process.env.CHROME_BIN ?? "google-chrome",
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-proxy-server",
    "--disable-background-networking",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--disable-search-engine-choice-screen",
    "--password-store=basic",
    "about:blank",
  ],
  { stderr: "ignore", stdout: "ignore" },
)
try {
  const file = join(profile, "DevToolsActivePort")
  for (let i = 0; i < 100 && !existsSync(file); i++) await Bun.sleep(100)
  const port = parseInt(readFileSync(file, "utf8"), 10)
  let epoch = ""
  for (let i = 0; i < 50 && !epoch; i++) {
    await Bun.sleep(100)
    epoch = await fetchBrowserEpoch(port)
  }
  assert(epoch)
  const [page] = await listPageTargets(port)
  assert(page)
  const socket = await openSocket(page.webSocketDebuggerUrl)
  try {
    await socket.call("Page.enable")
    await socket.call("Page.navigate", {
      url: `http://127.0.0.1:${site.port}/`,
    })
    await Bun.sleep(400)
    for (
      let i = 0;
      i < 50 && (await evaluate(socket, "document.title")) !== "nested-ok";
      i++
    )
      await Bun.sleep(100)
    assert.equal(await evaluate(socket, "document.title"), "nested-ok")
    const style = "getComputedStyle(document.body).color"
    const initial = await evaluate(socket, style)
    for (const scheme of ["dark", "light", "auto"]) {
      const pending = requestMedia(profile, page.id, epoch, scheme)
      assert.equal(await syncMedia(socket, profile, "other", epoch, ""), "")
      await syncMedia(socket, profile, page.id, epoch, "")
      const result = await pending
      const color = await evaluate(socket, style)
      assert.equal(
        color,
        scheme === "auto"
          ? initial
          : scheme === "dark"
            ? "rgb(255, 255, 255)"
            : "rgb(0, 0, 0)",
      )
      console.log(scheme, result.observed, color)
    }
  } finally {
    socket.close()
  }
} finally {
  site.stop(true)
  proc.kill()
  await proc.exited
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
}
