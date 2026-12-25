import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import {
  CdpProtocolError,
  type CdpSocket,
  evaluate,
  listPageTargets,
  openSocket,
} from "./cdp"
import { DesktopGuide } from "./desktop-guided"
import { type DesktopSite, desktopService } from "./desktop-login-sites"

const headed = test.skipIf(process.env.TEST_DESKTOP_LOGIN !== "1")
const owner = "fixture@example.test"
const password = "fixture-password"
const code = "123456"

async function until<T>(ready: () => T | Promise<T>) {
  for (let i = 0; i < 120; i++) {
    const result = await ready()
    if (result) return result
    await Bun.sleep(50)
  }
  throw Error("Chrome did not reach the expected state")
}

function waitForPage(tab: CdpSocket, condition: string) {
  return until(() =>
    evaluate(tab, `document.readyState==='complete' && (${condition})`).catch(
      (error) => {
        // A POST can replace the execution context during this read. Only
        // poll the new document, never repeat the action that navigated.
        if (
          error instanceof CdpProtocolError &&
          error.code === -32000 &&
          /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/.test(
            error.message,
          )
        )
          return false
        throw error
      },
    ),
  )
}

type Page = { guide: DesktopGuide; tab: CdpSocket; site: DesktopSite }
export async function withChrome(
  site: DesktopSite,
  run: (page: Page) => Promise<void>,
) {
  const home = mkdtempSync("/tmp/ob-guided-")
  const profile = join(home, "profile")
  const chrome = Bun.spawn(
    [
      process.env.CHROMIUM_EXECUTABLE_PATH || "/usr/bin/google-chrome",
      "--disable-search-engine-choice-screen",
      "--password-store=basic",
      "--disable-background-networking",
      "--disable-features=HttpsUpgrades",
      "--no-first-run",
      "--no-default-browser-check",
      "--no-sandbox",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "about:blank",
    ],
    { env: { ...process.env, HOME: home }, stderr: "ignore", stdout: "ignore" },
  )
  try {
    const active = join(profile, "DevToolsActivePort")
    await until(
      () =>
        existsSync(active) &&
        /^[1-9]\d{0,4}\n/.test(readFileSync(active, "utf8")),
    )
    const port = Number(readFileSync(active, "utf8").split("\n")[0])
    const target = await until(async () => (await listPageTargets(port))[0])
    const tab = await openSocket(target.webSocketDebuggerUrl)
    const guide = new DesktopGuide(site, port, target.id, () => true)
    try {
      await tab.call("Page.bringToFront")
      await tab.call("Page.navigate", { url: site.entry })
      await waitForPage(
        tab,
        "location.href !== 'about:blank' && document.hasFocus()",
      )
      await run({ guide, tab, site })
    } finally {
      guide.close()
      tab.close()
    }
  } finally {
    chrome.kill()
    await chrome.exited
    rmSync(home, { recursive: true, force: true })
  }
}

type View = Awaited<ReturnType<DesktopGuide["run"]>>
async function inspect(guide: DesktopGuide, phase: string) {
  return until(async () => {
    const result = await guide.run({ action: "inspect" })
    if (result.phase === phase) return result
  })
}

async function editor(guide: DesktopGuide, stage: string) {
  await inspect(guide, stage)
  return openEditor(guide, stage)
}

async function openEditor(guide: DesktopGuide, stage: string) {
  const view = await guide.run({ action: "editor", stage, en: true })
  expect(view.generation).toBeTruthy()
  expect(view.controls).toMatchObject(
    stage === "credentials"
      ? [{ role: "username" }, { role: "password" }]
      : [{ role: stage }],
  )
  const image = new Bun.Image(Buffer.from(view.image ?? "", "base64"))
  expect(await image.metadata()).toMatchObject({
    width: 480,
    height: 216,
    format: "jpeg",
  })
  return view
}

async function input(
  guide: DesktopGuide,
  view: View,
  event: Record<string, unknown>,
) {
  const result = await guide.run({
    action: "input",
    generation: view.generation,
    event,
  })
  expect(result.generation).toBeTruthy()
  expect(JSON.stringify(result)).not.toContain(owner)
  expect(JSON.stringify(result)).not.toContain(password)
  return result
}

async function commit(guide: DesktopGuide, view: View) {
  const result = await guide.run({
    action: "commit",
    generation: view.generation,
  })
  expect(result.phase).toBe("checking")
}

// Start only the real driver and a disposable, DNS-isolated Chrome. Replace
// every recipient with a loopback fixture, retaining the catalog paths.
export async function exerciseLogin(
  id: string,
  start: string,
  html: string,
  run: (
    fixture: Page & {
      posts: Record<string, string>[]
      show: (html: string, path?: string) => Promise<void>
    },
  ) => Promise<void>,
) {
  const pinned = desktopService(id)
  if (!pinned?.login || !pinned.fields) throw Error("Missing login recipe")
  const posts: Record<string, string>[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "POST")
        posts.push(
          Object.fromEntries(new URLSearchParams(await request.text())),
        )
      return new Response(
        "<!doctype html><style>input:not([type=hidden]){display:block;width:300px;height:40px}</style><body>" +
          html,
        {
          headers: { "content-type": "text/html", "cache-control": "no-store" },
        },
      )
    },
  })
  try {
    const origin = provider.url.origin
    const site = {
      ...pinned,
      origin,
      entry: origin + start,
      landing: origin + new URL(pinned.landing).pathname,
      homeOrigins: [],
      login: pinned.login.map((rule) => ({ ...rule, origin })),
    }
    await withChrome(site, async (page) => {
      const show = async (markup: string, path?: string) => {
        await evaluate(
          page.tab,
          (path
            ? "history.replaceState(null,''," + JSON.stringify(path) + ");"
            : "") +
            "document.body.innerHTML=" +
            JSON.stringify(markup) +
            ";void 0",
        )
      }
      await run({ ...page, posts, show })
    })
  } finally {
    provider.stop(true)
  }
}
export {
  code,
  commit,
  editor,
  headed,
  input,
  inspect,
  openEditor,
  owner,
  password,
  waitForPage,
  type View,
}
