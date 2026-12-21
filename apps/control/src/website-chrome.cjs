// Runs inside a disposable desktop image. Only control owns stdin/stdout and
// Chrome's debugging pipe. Never expose an HTTP debugging port or a profile.
const { spawn } = require("node:child_process")
const { existsSync } = require("node:fs")
const { createServer } = require("node:http")
const { connect } = require("node:net")
const { resolve4 } = require("node:dns/promises")
const { createInterface } = require("node:readline")
const { setTimeout: wait } = require("node:timers/promises")

// The control process prepends the shared publicAddress check and its isIPv4 import.

async function main() {
  // Proxy HTTPS only. Resolve and connect to the same public address even for
  // redirects, subresources and WebSockets. No implicit loopback exceptions.
  const proxy = createServer((_, res) => res.writeHead(403).end())
  proxy.on("connect", async (req, socket, head) => {
    socket.on("error", () => socket.destroy())
    try {
      const match = /^([a-z0-9.-]+):443$/i.exec(req.url)
      if (!match) throw Error()
      const addresses = await resolve4(match[1])
      if (!addresses.length || !addresses.every(publicAddress)) throw Error()
      const remote = connect(443, addresses[0], () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        remote.write(head)
        socket.pipe(remote).pipe(socket)
      })
      remote.on("error", () => socket.destroy())
      remote.on("close", () => socket.destroy())
      socket.on("close", () => remote.destroy())
    } catch {
      socket.destroy()
    }
  })
  await new Promise((ready) => proxy.listen(0, "127.0.0.1", ready))
  const chrome = spawn(
    existsSync("/usr/bin/google-chrome")
      ? "/usr/bin/google-chrome"
      : "/usr/bin/chromium",
    [
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-extensions",
      "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--proxy-bypass-list=<-loopback>",
      "--proxy-server=http://127.0.0.1:" + proxy.address().port,
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--remote-debugging-pipe",
      "--user-data-dir=/tmp/private-profile",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  )
  chrome.on("exit", () => process.exit(1))
  let seq = 0
  const pending = new Map()
  function call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      chrome.stdio[3].write(
        JSON.stringify({ id, method, params, sessionId }) + "\0",
      )
    })
  }
  let rest = ""
  chrome.stdio[4].setEncoding("utf8").on("data", (data) => {
    const parts = (rest + data).split("\0")
    rest = parts.pop()
    for (const part of parts) {
      const msg = JSON.parse(part)
      if (msg.method === "Fetch.requestPaused") {
        const { requestId, request } = msg.params
        const permit = new URL(request.url).origin === origin
        void call(
          permit ? "Fetch.continueRequest" : "Fetch.failRequest",
          permit
            ? { requestId }
            : { requestId, errorReason: "BlockedByClient" },
          msg.sessionId,
        ).catch(() => {})
        continue
      }
      const waiter = pending.get(msg.id)
      if (!waiter) continue
      pending.delete(msg.id)
      if (msg.error) waiter.reject(Error())
      else waiter.resolve(msg.result)
    }
  })
  const { browserContextId } = await call("Target.createBrowserContext")
  await call("Browser.setDownloadBehavior", {
    behavior: "deny",
    browserContextId,
  })
  let session, tab, origin
  const send = (method, params) => call(method, params, session)
  async function fresh(url) {
    const { targetId } = await call("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    })
    session = (await call("Target.attachToTarget", { targetId, flatten: true }))
      .sessionId
    if (tab) await call("Target.closeTarget", { targetId: tab })
    tab = targetId
    await send("Emulation.setDeviceMetricsOverride", {
      width: 960,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await send("Page.enable")
    await send("Fetch.enable", { patterns: [{ resourceType: "Document" }] })
    await send("Page.navigate", { url })
  }
  async function evaluate(fn, args) {
    const { frameTree } = await send("Page.getFrameTree")
    if (new URL(frameTree.frame.url).origin !== origin) throw Error()
    const { executionContextId } = await send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "open-bot",
    })
    const { result, exceptionDetails } = await send("Runtime.evaluate", {
      contextId: executionContextId,
      returnByValue: true,
      expression:
        "(" + fn.toString() + ")(" + JSON.stringify({ ...args, origin }) + ")",
    })
    if (exceptionDetails) throw Error()
    return result.value
  }
  // Never send page code from the client. Recheck in the exact document and
  // isolated JS world doing the fill, including form and submit destinations.
  function interact({
    origin,
    agent,
    action,
    username,
    password,
    code,
    text,
    x,
    y,
    dy,
  }) {
    if (location.origin !== origin || !isSecureContext || window !== top)
      throw Error()
    const visible = (el) =>
      el.getClientRects().length &&
      getComputedStyle(el).visibility === "visible" &&
      !el.disabled
    const inputs = [...document.querySelectorAll("input")].filter(visible)
    const sensitive = (el) =>
      el.type === "password" ||
      /one-time-code|new-password|current-password/.test(el.autocomplete)
    if (agent && inputs.some(sensitive)) return false
    const fill = (el, value) => {
      if (!el || el.readOnly || !visible(el)) throw Error()
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      ).set.call(el, value)
      el.dispatchEvent(new Event("input", { bubbles: true }))
      el.dispatchEvent(new Event("change", { bubbles: true }))
    }
    if (action === "login" || action === "code" || action === "username") {
      const fields = inputs.filter((el) =>
        action === "login"
          ? el.type === "password" && el.autocomplete !== "new-password"
          : action === "username"
            ? ["text", "email", "tel"].includes(el.type) && !sensitive(el)
            : el.autocomplete === "one-time-code" ||
              /otp|code|pin/i.test(
                el.name + " " + el.id + " " + el.placeholder,
              ),
      )
      if (fields.length !== 1) return false
      const field = fields[0]
      const form = field.form
      const safe = () =>
        !form ||
        (new URL(form.action).origin === origin &&
          form.method !== "get" &&
          !form.querySelector("[formaction],[formmethod]"))
      if (!safe()) return false
      if (action === "login") {
        const names = inputs.filter(
          (el) =>
            el.form === form &&
            ["email", "text", "tel"].includes(el.type) &&
            !sensitive(el),
        )
        if (
          names.length > 1 ||
          inputs.filter((el) => el.type === "password").length !== 1
        )
          return false
        if (names.length) fill(names[0], username)
      }
      if (!safe()) return false
      fill(
        field,
        action === "login" ? password : action === "code" ? code : username,
      )
      if (form && safe()) form.requestSubmit()
      return true
    }
    if (action === "scroll") window.scrollBy(0, dy)
    if (action === "click" || action === "type") {
      const el = document.elementFromPoint(x, y)
      if (!el || sensitive(el)) return false
      if (action === "click") el.click()
      else {
        if (!["text", "search", "email", "tel", "url"].includes(el.type))
          return false
        fill(el, text)
      }
    }
    return true
  }
  function view({ origin, agent }) {
    if (location.origin !== origin || !isSecureContext || !document.body)
      throw Error()
    const blocked = [
      ...document.querySelectorAll(
        'input[type=password],input[autocomplete="one-time-code"]',
      ),
    ].some(
      (el) =>
        el.getClientRects().length &&
        getComputedStyle(el).visibility !== "hidden",
    )
    if (!agent || blocked) return { blocked }
    const controls = []
    for (const el of document.querySelectorAll(
      "a,button,input,select,[role=button],[role=link]",
    )) {
      const r = el.getBoundingClientRect()
      const x = Math.floor(r.x + r.width / 2),
        y = Math.floor(r.y + r.height / 2)
      if (!el.contains(document.elementFromPoint(x, y))) continue
      controls.push({
        x,
        y,
        label: (
          el.innerText ||
          el.getAttribute("aria-label") ||
          el.placeholder ||
          el.type ||
          el.tagName
        ).slice(0, 120),
      })
      if (controls.length === 100) break
    }
    return { text: document.body.innerText.slice(0, 12000), controls }
  }
  const secrets = new Set()
  for await (const line of createInterface({ input: process.stdin })) {
    const cmd = JSON.parse(line)
    let filled = false
    try {
      if (cmd.password) secrets.add(cmd.password)
      if (cmd.code) secrets.add(cmd.code)
      if (cmd.action === "open") origin = cmd.origin
      if (["open", "navigate", "review"].includes(cmd.action)) {
        const url = new URL(cmd.path || "/", origin)
        if (url.origin !== origin || url.username || url.password) throw Error()
        await fresh(url.href)
      } else if (cmd.action !== "read") {
        if (!(await evaluate(interact, cmd))) {
          console.log(JSON.stringify({ refused: true }))
          continue
        }
        filled = cmd.action === "login"
      }
      if (cmd.action !== "read") await wait(1100)
      const result = await evaluate(view, { agent: cmd.agent })
      if (!cmd.agent)
        result.image = (
          await send("Page.captureScreenshot", { format: "jpeg", quality: 75 })
        ).data
      if (
        cmd.agent &&
        [...secrets].some((value) =>
          JSON.stringify(result).includes(JSON.stringify(value).slice(1, -1)),
        )
      )
        throw Error()
      console.log(JSON.stringify(result))
    } catch {
      console.log(JSON.stringify({ unavailable: true, filled }))
    }
  }
  process.exit(0)
}
main().catch(() => process.exit(1))
