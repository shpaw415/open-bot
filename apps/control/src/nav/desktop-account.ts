import { evaluate, listPageTargets, openSocket } from "./cdp"
import {
  type DesktopSite,
  loginLanding,
  reviewStamp,
  taskLanding,
} from "./desktop-login-sites"
import { loginElements } from "./login-elements"

// With no prior review, capture an owner-only preview. Confirmation checks
// the same document again without taking or returning another screenshot.
export async function checkLanding(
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
    const documentFrame = async () => {
      const { frameTree } = (await socket.call("Page.getFrameTree")) as {
        frameTree: {
          frame: {
            id: string
            loaderId: string
            url: string
            urlFragment?: string
          }
        }
      }
      const frame = frameTree.frame
      const url = frame.url + (frame.urlFragment ?? "")
      return { id: frame.id, url, generation: reviewStamp(frame.loaderId, url) }
    }
    const frame = await documentFrame()
    if (frame.url !== tab.url || (reviewed && frame.generation !== reviewed))
      return "notReady"
    // Owner confirmation is required. This is a veto for an unfinished
    // sign-in, never proof of identity or a guess at why a form failed.
    const { executionContextId } = (await socket.call(
      "Page.createIsolatedWorld",
      { frameId: frame.id, worldName: "open-bot-owner-login" },
    )) as { executionContextId: number }
    const check = () =>
      evaluate(
        socket,
        `(() => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return "wrongTab"
      if (document.readyState === "loading" || !document.body || !document.body.childElementCount) return "notReady"
      const dom = (${loginElements.toString()})(${JSON.stringify(site.fields ?? null)})
      return dom.accountReady() ? "confirmed" : "stillSigningIn"
    })()`,
        { contextId: executionContextId },
      )
    const result = await check()
    if (result === "wrongTab" || result === "stillSigningIn") return result
    if (result !== "confirmed") return "notReady"
    let image: string | undefined
    if (!reviewed) {
      if ((await documentFrame()).generation !== frame.generation)
        return "notReady"
      const { data } = (await socket.call("Page.captureScreenshot", {
        format: "jpeg",
        quality: 85,
      })) as { data: string }
      // A site can bring the sign-in form back without navigating.
      if (!data || data.length > 2000000 || (await check()) !== "confirmed")
        return "notReady"
      image = data
    }
    const after = (await listPageTargets(port)).find((t) => t.id === target)
    if (
      after?.url !== tab.url ||
      (await documentFrame()).generation !== frame.generation
    )
      return "notReady"
    return {
      landing: taskLanding(site, tab.url),
      generation: frame.generation,
      image,
    }
  } finally {
    socket.close()
  }
}
