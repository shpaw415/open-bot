// Runs as the regular desktop user. This program never receives credentials,
// reads cookies, submits a form or returns page content to the controller.
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import {
  evaluate,
  listPageTargets,
  openSocket,
  readActiveTabId,
  writeActiveTabId,
} from "./cdp"
import {
  type DesktopSite,
  desktopSite,
  loginLanding,
  reviewStamp,
  taskLanding,
} from "./desktop-login-sites"

import { loginPort } from "./login-epoch"
import { loginElements } from "./login-elements"

type Marker = {
  epoch?: string
  id: string
  port: number
  target?: string
  origin: string
}
type Runtime = {
  port: () => number
  recording: () => boolean
  epoch?: string
  reviewed?: string
  gone?: (port: number) => boolean
}
const read = (path: string) => readFileSync(path, "utf8").trim()
const timeout = () => AbortSignal.timeout(3000)

// The session flock is shared with normal takeover operations. Publish
// each complete claim atomically so cancellation can always read it.
function saveClaim(path: string, value: string) {
  const next = path + "." + crypto.randomUUID() + ".tmp"
  try {
    writeFileSync(next, value, { flag: "wx", mode: 0o600 })
    renameSync(next, path)
  } finally {
    rmSync(next, { force: true })
  }
}

async function newTab(port: number, url: string) {
  const response = await fetch(
    "http://127.0.0.1:" + port + "/json/new?" + encodeURIComponent(url),
    {
      method: "PUT",
      signal: timeout(),
    },
  )
  if (!response.ok) throw Error()
  const { id } = (await response.json()) as { id: string }
  if (!/^[A-F0-9]{32}$/i.test(id)) throw Error()
  return id
}

async function closeTab(port: number, target: string) {
  if (!(await listPageTargets(port)).some((t) => t.id === target)) return
  const version = await fetch("http://127.0.0.1:" + port + "/json/version", {
    signal: timeout(),
  })
  const { webSocketDebuggerUrl } = (await version.json()) as {
    webSocketDebuggerUrl: string
  }
  const browser = await openSocket(webSocketDebuggerUrl, undefined, 3000)
  try {
    // A navigation committing while Chrome receives the close can win
    // even after success=true. Check the exact target before retrying.
    for (let i = 0; i < 24; i++) {
      if (!(await listPageTargets(port)).some((t) => t.id === target)) return
      if (i % 6 === 0)
        await browser
          .call("Target.closeTarget", { targetId: target })
          .catch(() => {})
      await Bun.sleep(100)
    }
  } finally {
    browser.close()
  }
  throw Error()
}

async function checkLanding(
  site: DesktopSite,
  port: number,
  target: string,
  reviewed?: string,
) {
  const tab = (await listPageTargets(port)).find((t) => t.id === target)
  if (!tab) return "tabClosed"
  const state = loginLanding(site, tab.url)
  if (state !== "home") return state
  const socket = await openSocket(tab.webSocketDebuggerUrl, undefined, 10000)
  try {
    const sameDocument = async () => {
      if (!reviewed) return true
      const { frameTree } = (await socket.call("Page.getFrameTree")) as {
        frameTree: {
          frame: { loaderId: string; url: string; urlFragment?: string }
        }
      }
      const frame = frameTree.frame
      return (
        reviewStamp(frame.loaderId, frame.url + (frame.urlFragment ?? "")) ===
        reviewed
      )
    }
    if (!(await sameDocument())) return "notReady"
    // Owner confirmation is required. This is a veto for an unfinished
    // sign-in, never proof of identity or a guess at why a form failed.
    const { frameTree } = (await socket.call("Page.getFrameTree")) as {
      frameTree: { frame: { id: string } }
    }
    const { executionContextId } = (await socket.call(
      "Page.createIsolatedWorld",
      { frameId: frameTree.frame.id, worldName: "open-bot-owner-login" },
    )) as { executionContextId: number }
    const result = await evaluate(
      socket,
      `(() => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return "wrongTab"
      if (document.readyState === "loading" || !document.body || !document.body.childElementCount) return "notReady"
      const dom = (${loginElements.toString()})(${JSON.stringify(site.fields ?? null)})
      return dom.accountReady() ? "confirmed" : "stillSigningIn"
    })()`,
      { contextId: executionContextId },
    )
    if (result === "wrongTab" || result === "stillSigningIn") return result
    const after = (await listPageTargets(port)).find((t) => t.id === target)
    return result === "confirmed" &&
      after?.url === tab.url &&
      (await sameDocument())
      ? { landing: taskLanding(site, tab.url) }
      : "notReady"
  } finally {
    socket.close()
  }
}

export async function desktopTab(
  action: string,
  session: string,
  id: string,
  site: DesktopSite,
  runtime: Runtime,
) {
  if (!/^[\w-]{1,128}$/.test(session) || !/^[a-f0-9-]{36}$/.test(id))
    throw Error()
  const path = join(process.env.HOME || "/home/agent", ".open-bot/vnc", session)
  const hold = path + ".hold"
  const marker = path + ".login"
  const release = () => {
    if (read(hold) !== id || JSON.parse(read(marker)).id !== id) throw Error()
    writeFileSync(marker + "-ended", "")
    unlinkSync(marker)
    unlinkSync(hold)
  }
  if (action === "open") {
    const port = runtime.port()
    if (existsSync(hold) || existsSync(marker)) return "busy"
    const lease: Marker = {
      id,
      port,
      origin: site.origin,
      epoch: runtime.epoch,
    }
    saveClaim(hold, id)
    try {
      saveClaim(marker, JSON.stringify(lease))
    } catch {
      if (read(hold) === id) unlinkSync(hold)
      throw Error()
    }
    try {
      if (runtime.recording()) {
        release()
        return "recording"
      }
      if (runtime.port() !== port) throw Error()
      // Register the blank tab before navigation. A timeout can never
      // leave a login page untracked in the desktop.
      lease.target = await newTab(port, "about:blank")
      saveClaim(marker, JSON.stringify(lease))
      const tab = (await listPageTargets(port)).find(
        (t) => t.id === lease.target,
      )
      if (!tab || runtime.port() !== port || read(hold) !== id) throw Error()
      const socket = await openSocket(
        tab.webSocketDebuggerUrl,
        undefined,
        10000,
      )
      try {
        await socket.call("Page.bringToFront")
        const nav = (await socket.call(
          "Page.navigate",
          { url: site.entry },
          { timeoutMs: 10000 },
        )) as { errorText?: string }
        if (nav.errorText) throw Error()
      } finally {
        socket.close()
      }
      return "desktop"
    } catch {
      if (lease.target && runtime.port() === port)
        await closeTab(port, lease.target)
      release()
      return "unavailable"
    }
  }
  if (!existsSync(marker)) {
    if (action !== "cancel") return "interrupted"
    // Process death can split the two file operations on claim or release.
    // The shared flock guarantees we never clear a newer or manual hold.
    if (existsSync(hold) && read(hold) === id) unlinkSync(hold)
    return "cancelled"
  }
  const lease: Marker = JSON.parse(read(marker))
  if (
    lease.id !== id ||
    lease.epoch !== runtime.epoch ||
    read(hold) !== id ||
    lease.origin !== site.origin ||
    !Number.isSafeInteger(lease.port)
  )
    return "interrupted"
  const { target, port } = lease
  if (target && !/^[A-F0-9]{32}$/i.test(target)) throw Error()
  // A dead browser cannot validate a live port ticket. Only after the
  // exact marker and hold match may we clear it without touching CDP.
  if (action === "cancel" && runtime.gone?.(port)) {
    release()
    return "cancelled"
  }
  if (port !== runtime.port()) return "interrupted"
  if (action === "cancel") {
    if (target) await closeTab(port, target)
    release()
    return "cancelled"
  }
  if (action !== "finish" || !target) return "interrupted"
  const result = await checkLanding(site, port, target, runtime.reviewed)
  if (typeof result === "string") return result
  if (runtime.port() !== port || read(hold) !== id) throw Error()
  // Continue in the same profile. Drop the sign-in tab's history, form
  // state and debug events. Never pass through a provider's return URL.
  const task = await newTab(port, result.landing)
  await closeTab(port, target)
  writeActiveTabId(session, task)
  if (readActiveTabId(session) !== task) throw Error()
  release()
  return "completed"
}

if (import.meta.main) {
  const [, , action, session, id, origin] = process.argv
  try {
    const site = origin && desktopSite(origin)
    if (!action || !session || !id || !site || site.origin !== origin)
      throw Error()
    console.log(
      await desktopTab(action, session, id, site, {
        port: () => loginPort(session),
        epoch: process.env.OPEN_BOT_LOGIN_EPOCH,
        reviewed: process.env.OPEN_BOT_LOGIN_REVIEW,
        gone: (port) =>
          Bun.spawnSync(
            [
              "pgrep",
              "-f",
              "--",
              "[ -]remote-debugging-port=" + port + "([[:space:]]|$)",
            ],
            { stdout: "ignore" },
          ).exitCode === 1,
        recording: () => {
          const status = Bun.spawnSync(
            ["/usr/local/bin/ob-record", "--session", session, "status"],
            { stderr: "ignore" },
          )
          if (!status.success) throw Error()
          return JSON.parse(status.stdout.toString()).recording !== false
        },
      }),
    )
  } catch {
    console.log("unavailable")
  }
}
