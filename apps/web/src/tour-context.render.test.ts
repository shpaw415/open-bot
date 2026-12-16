import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { replyTourContext } from "./tour-context"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(async () => { if (own) await GlobalRegistrator.unregister() })

test("only a focused visible tab posts a redacted snapshot of the primary dashboard", () => {
  const original = globalThis.fetch, url = location.href, state = history.state
  const focus = Object.getOwnPropertyDescriptor(document, "hasFocus")
  const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
  const host = document.createElement("div")
  const posts: RequestInit[] = []
  let focused = false, hidden = false
  const nonce = crypto.randomUUID()
  try {
    Object.defineProperties(document, {
      hasFocus: { configurable: true, value: () => focused },
      visibilityState: { configurable: true, get: () => hidden ? "hidden" : "visible" },
    })
    globalThis.fetch = (async (path, init) => {
      if (path === "/api/tours" && init) posts.push(init)
      return Response.json({})
    }) as typeof fetch
    history.replaceState(null, "", "/chat?thread=secret&job=new#secret")
    host.innerHTML = `<button data-ob-tour="account" aria-disabled="true">secret</button>
      <main id="ob-main" data-ob-tour="page">
        <input data-ob-tour="chat.write" value="secret" disabled>
        <div data-ob-tour="chat.write"></div><div data-ob-tour="secret"></div>
        <div hidden><div data-ob-tour="chat.model"></div></div>
        <div style="opacity:0"><div data-ob-tour="chat.tools"></div></div>
        <div data-ob-tour="chat.effort" style="visibility:hidden"></div>
        <div data-ob-tour="plugin.settings" data-tour-owner="secret"></div>
        <div data-ob-tour="chat.attach" id="offscreen"></div>
      </main><div id="ob-main-2"><div data-ob-tour="projects.add"></div></div>
      <div role="dialog"><textarea data-ob-tour="job.message">secret</textarea></div>`
    document.body.append(host)
    for (const node of host.querySelectorAll("[data-ob-tour]")) {
      node.getBoundingClientRect = () => new DOMRect(10, node.id === "offscreen" ? 99999 : 10, 50, 20)
    }
    replyTourContext({ nonce }, false, "en")
    focused = hidden = true
    replyTourContext({ nonce }, false, "en")
    hidden = false
    replyTourContext({ nonce: "secret" }, false, "en")
    expect(posts).toHaveLength(0)
    replyTourContext({ nonce, extra: "secret" }, false, "en")
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({ method: "POST", credentials: "same-origin", referrerPolicy: "no-referrer" })
    expect(JSON.parse(String(posts[0].body))).toEqual({
      op: "context", nonce, page: "/chat", layout: "desktop", language: "en",
      targets: [{ name: "account", disabled: true }, { name: "page", disabled: false },
        { name: "chat.write", disabled: true }],
    })
    host.querySelector("#ob-main-2")!.remove()
    history.replaceState(null, "", "/automations?job=secret")
    replyTourContext({ nonce }, false, "en")
    expect(JSON.parse(String(posts.at(-1)?.body)).targets).not.toContainEqual({ name: "job.message", disabled: false })
    host.remove()
    for (const [path, page] of [["/automations?job=new&other=secret", "/automations?job=new"],
      ["/automations?job=secret", "/automations"], ["/secret:tab?token=secret", null]] as const) {
      history.replaceState(null, "", path)
      const nonce = crypto.randomUUID()
      replyTourContext({ nonce }, true, "fr")
      expect(JSON.parse(String(posts.at(-1)?.body))).toEqual({
        op: "context", nonce, page, layout: "mobile", language: "fr", targets: [],
      })
    }
  } finally {
    host.remove()
    globalThis.fetch = original
    history.replaceState(state, "", url)
    if (focus) Object.defineProperty(document, "hasFocus", focus)
    else Reflect.deleteProperty(document, "hasFocus")
    if (visibility) Object.defineProperty(document, "visibilityState", visibility)
    else Reflect.deleteProperty(document, "visibilityState")
  }
})
