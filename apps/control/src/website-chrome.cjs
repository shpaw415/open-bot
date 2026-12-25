// Runs inside a disposable desktop image. Only control owns stdin/stdout and
// Chrome's debugging pipe. Never expose an HTTP debugging port or a profile.
const { spawn } = require("node:child_process")
const { existsSync, mkdirSync, writeFileSync } = require("node:fs")
const { createServer } = require("node:http")
const { connect } = require("node:net")
const { resolve4 } = require("node:dns/promises")
const { createInterface } = require("node:readline")
const { setTimeout: wait } = require("node:timers/promises")

// The control process prepends the shared publicAddress check and its isIPv4 import.

async function main() {
  let privateLogin = false,
    builtin,
    editor,
    blocker
  const proxyAddress = process.env.OB_WEBSITE_PROXY
  if (
    proxyAddress !== undefined &&
    proxyAddress !== "/run/ob-egress/proxy.sock"
  )
    throw Error()
  // A configured exit has no direct-DNS or direct-connect fallback. Pass
  // only the approved host, never Chrome's proxy headers, across this hop.
  function throughExit(host, socket, head) {
    const generation = origin
    const remote = connect({ path: proxyAddress }, () => {
      remote.write(
        "CONNECT " + host + ":443 HTTP/1.1\r\nHost: " + host + ":443\r\n\r\n",
      )
    })
    let reply = Buffer.alloc(0)
    const receive = (data) => {
      reply = Buffer.concat([reply, data])
      const end = reply.indexOf("\r\n\r\n")
      if (reply.length > 8192 || origin !== generation) return socket.destroy()
      if (end < 0) return
      if (!/^HTTP\/1\.[01] 200(?: |\r)/.test(reply.toString("ascii")))
        return socket.destroy()
      remote.off("data", receive)
      remote.setTimeout(0)
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      socket.write(reply.subarray(end + 4))
      remote.write(head)
      socket.pipe(remote).pipe(socket)
    }
    remote.setTimeout(5000, () => socket.destroy())
    remote.on("data", receive)
    remote.on("error", () => socket.destroy())
    remote.on("close", () => socket.destroy())
    socket.on("close", () => remote.destroy())
  }
  // Proxy HTTPS only. Resolve and connect to the same public address even for
  // redirects, subresources and WebSockets. No implicit loopback exceptions.
  // No live cross-origin route is approved. The hermetic pilot supplies a
  // reviewed constant at build time, never from an agent request or a page.
  const route = null
  let provider = false,
    returned = false,
    sealed = false,
    state,
    popup,
    popupExpected = false
  const tunnels = new Set()
  const proxy = createServer((_, res) => res.writeHead(403).end())
  proxy.on("connect", async (req, socket, head) => {
    socket.on("error", () => socket.destroy())
    try {
      const match = /^([a-z0-9.-]+):443$/i.exec(req.url)
      if (!match || !origin || "https://" + match[1].toLowerCase() !== origin)
        throw Error()
      if (proxyAddress !== undefined) {
        tunnels.add(socket)
        socket.once("close", () => tunnels.delete(socket))
        return throughExit(match[1], socket, head)
      }
      const addresses = await resolve4(match[1])
      if (!addresses.length || !addresses.every(publicAddress)) throw Error()
      if ("https://" + match[1].toLowerCase() !== origin) throw Error()
      tunnels.add(socket)
      socket.once("close", () => tunnels.delete(socket))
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
  // The browser profile lives only on this request's private tmpfs.
  mkdirSync("/tmp/private-profile/Default", { recursive: true, mode: 0o700 })
  writeFileSync(
    "/tmp/private-profile/Default/Preferences",
    JSON.stringify({
      credentials_enable_service: false,
      credentials_enable_autosignin: false,
      profile: { password_manager_enabled: false },
      autofill: { profile_enabled: false, credit_card_enabled: false },
    }),
    { mode: 0o600 },
  )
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
      if (msg.method === "Target.attachedToTarget") {
        const { targetInfo, sessionId, waitingForDebugger } = msg.params
        if (!waitingForDebugger) continue
        if (editor && targetInfo.browserContextId === editor.context) {
          void call("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(
            () => {},
          )
          continue
        }
        if (
          !popupExpected ||
          popup ||
          targetInfo.type !== "page" ||
          targetInfo.openerId !== tab ||
          targetInfo.browserContextId !== browserContextId
        ) {
          void call("Target.closeTarget", {
            targetId: targetInfo.targetId,
          }).catch(() => {})
          continue
        }
        popupExpected = false
        popup = { tab: targetInfo.targetId, session: sessionId }
        void configure(sessionId)
          .then(() => call("Runtime.runIfWaitingForDebugger", {}, sessionId))
          .catch(() => {
            external = true
          })
        continue
      }
      if (
        privateLogin &&
        msg.method === "Network.responseReceived" &&
        msg.sessionId === session
      ) {
        const { type, frameId, response } = msg.params
        if (
          ["Document", "Fetch", "XHR"].includes(type) &&
          frameId === tab &&
          response.status === 429
        )
          blocker = "limited"
      }
      if (msg.method === "Fetch.requestPaused") {
        const { requestId, request } = msg.params
        const dest = new URL(request.url)
        let permit = dest.origin === origin && !dest.username && !dest.password
        if (privateLogin && builtin && !shared) {
          const top =
            msg.params.resourceType === "Document" &&
            msg.params.frameId === tab &&
            msg.sessionId === session
          permit =
            permit &&
            top &&
            dest.origin === builtin.origin &&
            !dest.search &&
            ((request.method === "GET" &&
              [builtin.path, builtin.review].includes(dest.pathname)) ||
              (request.method === "POST" &&
                builtin.posts.includes(dest.pathname)))
        }
        if (route && provider && !sealed) {
          const top =
            msg.params.resourceType === "Document" &&
            (msg.params.frameId === tab || msg.params.frameId === popup?.tab)
          permit = false
          if (
            top &&
            origin === route.service &&
            dest.origin === route.provider &&
            dest.pathname === route.entry &&
            dest.searchParams.get("state") === state &&
            request.method === "GET"
          ) {
            origin = route.provider
            permit = true
          } else if (
            top &&
            origin === route.provider &&
            dest.origin === origin &&
            route.posts.includes(dest.pathname) &&
            request.method === "POST"
          )
            permit = true
          else if (
            top &&
            origin === route.provider &&
            dest.origin === route.service &&
            dest.pathname === route.callback &&
            dest.searchParams.get("state") === state &&
            request.method === "GET" &&
            submittedProvider
          ) {
            origin = route.service
            returned = true
            permit = true
          }
        }
        if (privateLogin && (blocker || external)) permit = false
        if (
          !permit &&
          msg.params.resourceType === "Document" &&
          msg.sessionId === session &&
          msg.params.frameId === tab
        )
          external = true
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
  let submittedProvider = false
  let { browserContextId } = await call("Target.createBrowserContext")
  await call("Browser.setDownloadBehavior", {
    behavior: "deny",
    browserContextId,
  })
  let session,
    tab,
    origin,
    previous,
    proof,
    loginPath,
    loginName,
    expected,
    clean = false,
    shared = false
  const send = (method, params) => call(method, params, session)
  async function fresh(url, keep = false) {
    if (keep) previous = { session, tab }
    const { targetId } = await call("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    })
    session = (await call("Target.attachToTarget", { targetId, flatten: true }))
      .sessionId
    if (tab && !keep) await call("Target.closeTarget", { targetId: tab })
    tab = targetId
    await configure(session)
    await send("Page.navigate", { url })
  }
  async function configure(sid) {
    const configureCall = (method, params) => call(method, params, sid)
    await configureCall("Emulation.setDeviceMetricsOverride", {
      width: 960,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await configureCall("Page.enable")
    if (privateLogin) {
      await configureCall("Network.enable")
      if (!route)
        await configureCall("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        })
    }
    await configureCall("Fetch.enable", {
      patterns: route || privateLogin ? [{}] : [{ resourceType: "Document" }],
    })
    await configureCall("Network.setBypassServiceWorker", { bypass: true })
  }
  async function isolateReturn() {
    if (!returned || sealed || origin !== route.service) throw Error()
    const { cookies } = await call("Storage.getCookies", { browserContextId })
    const serviceCookie = cookies.find(
      (c) =>
        c.name === route.cookie &&
        c.name.startsWith("__Host-") &&
        c.domain === new URL(route.service).hostname &&
        c.path === "/" &&
        c.secure &&
        c.httpOnly,
    )
    if (!serviceCookie) throw Error()
    await call("Target.setAutoAttach", {
      autoAttach: false,
      waitForDebuggerOnStart: false,
      flatten: true,
    })
    await call("Target.disposeBrowserContext", { browserContextId })
    for (const s of tunnels) s.destroy()
    sealed = true
    tab = session = previous = popup = undefined
    ;({ browserContextId } = await call("Target.createBrowserContext"))
    await call("Browser.setDownloadBehavior", {
      behavior: "deny",
      browserContextId,
    })
    await call("Storage.setCookies", {
      browserContextId,
      cookies: [
        {
          name: serviceCookie.name,
          value: serviceCookie.value,
          url: route.service,
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "Strict",
        },
      ],
    })
    await fresh(route.service + route.review)
    clean = true
    submission = undefined
  }
  async function discardPrevious() {
    if (previous) await call("Target.closeTarget", { targetId: previous.tab })
    previous = undefined
  }
  async function evaluate(fn, args, offline = false) {
    const sid = offline ? editor.session : session
    const { frameTree } = await call("Page.getFrameTree", {}, sid)
    if (
      offline
        ? frameTree.frame.url !== "about:blank" ||
          frameTree.frame.id !== editor.target
        : new URL(frameTree.frame.url).origin !== origin
    )
      throw Error()
    const { executionContextId } = await call(
      "Page.createIsolatedWorld",
      {
        frameId: frameTree.frame.id,
        worldName: "open-bot",
      },
      sid,
    )
    const { result, exceptionDetails } = await call(
      "Runtime.evaluate",
      {
        contextId: executionContextId,
        returnByValue: true,
        awaitPromise: true,
        userGesture: args.action === "enter",
        expression:
          "(" +
          fn.toString() +
          ")(" +
          JSON.stringify({
            ...args,
            origin,
            route,
            privateLogin,
            builtin,
            editorStage: offline ? editor.stage : undefined,
            editorIdentifier: offline ? editor.identifier : undefined,
          }) +
          ")",
      },
      sid,
    )
    if (exceptionDetails) throw Error()
    return result.value
  }
  // Never send page code from the client. Recheck in the exact document and
  // isolated JS world doing the fill, including form and submit destinations.
  async function interact({
    route,
    handle,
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
    loginName,
    expected,
    checkFailure,
    privateLogin,
    builtin,
    editorStage,
    editorIdentifier,
    event,
    generation,
  }) {
    if (
      window !== top ||
      (editorStage
        ? location.href !== "about:blank" || window.opener
        : location.origin !== origin || !isSecureContext)
    )
      throw Error()
    const random = () =>
      Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
        n.toString(16).padStart(8, "0"),
      ).join("")
    // Isolated-world handles bind a snapshot to these exact live nodes.
    globalThis.__loginNodes ??= new WeakMap()
    const ids = globalThis.__loginNodes
    const id = (el) => {
      if (!el) return null
      // Explicit discovery handles follow the CLI UUID contract. The
      // network-disabled about:blank editor has no secure-context UUID API.
      if (!ids.has(el))
        ids.set(el, editorStage ? random() : crypto.randomUUID())
      return ids.get(el)
    }
    const displayed = (el) =>
      !!el &&
      !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
      el.getClientRects().length &&
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    const exposed = (el) => {
      if (!displayed(el)) return false
      const r = el.getBoundingClientRect()
      const x = r.x + r.width / 2,
        y = r.y + r.height / 2
      return (
        x >= 0 &&
        x < innerWidth &&
        y >= 0 &&
        y < innerHeight &&
        el.contains(document.elementFromPoint(x, y))
      )
    }
    const visible = (el) =>
      displayed(el) && !el.matches(":disabled,[aria-disabled=true]")
    const all = [...document.querySelectorAll("input")].filter(displayed)
    const label = (el) =>
      [
        el.getAttribute("aria-label"),
        el.placeholder,
        el.name,
        el.id,
        ...[...(el.labels ?? [])].map((l) => l.innerText),
        ...(el.getAttribute("aria-labelledby") ?? "")
          .split(/\s+/)
          .map((ref) => document.getElementById(ref)?.innerText),
      ].join(" ")
    let unsupportedEntry = false
    const entryLabel = (el) => {
      if (
        !visible(el) ||
        !exposed(el) ||
        el.closest("form,[form]") ||
        el.hasAttribute("download")
      )
        return
      const name = (el.innerText || el.getAttribute("aria-label") || "")
        .trim()
        .replace(/\s+/g, " ")
      if (
        !/^(?:sign in|log in|login|connexion|se connecter|me connecter|continue with facebook|continuer avec facebook)$/i.test(
          name,
        )
      )
        return
      if (el.href) {
        const u = new URL(el.href)
        if (
          route &&
          origin === route.service &&
          u.origin === route.provider &&
          u.pathname === route.entry &&
          !u.username &&
          !u.password &&
          /^[a-z0-9_-]{16,128}$/i.test(u.searchParams.get("state") ?? "") &&
          /facebook/i.test(name)
        )
          return "facebook"
        if (u.origin !== origin) unsupportedEntry = true
        if (
          u.origin !== origin ||
          u.username ||
          u.password ||
          /signup|register|reset|logout|delete|recovery/i.test(u.pathname)
        )
          return
      }
      return /facebook/i.test(name) ? "facebook" : "sign_in"
    }
    if (action === "enter") {
      const el = [
        ...document.querySelectorAll("a[href],button,[role=button]"),
      ].find((el) => id(el) === handle)
      if (!el || !entryLabel(el) || all.some((el) => el.type === "password"))
        return false
      if (
        !expected ||
        entryLabel(el) !== expected.label ||
        el.href !== expected.href ||
        el.target !== expected.target
      )
        return false
      el.click()
      return true
    }
    const inputs = all.filter(visible)
    const sensitive = (el) =>
      el.type === "password" ||
      /one-time-code|new-password|current-password/.test(el.autocomplete)
    const otp = (el) =>
      el.autocomplete === "one-time-code" ||
      /^(otp|code|pin|totp|verification[_-]?code|auth[_-]?code|mfa[_-]?code)$/i.test(
        el.name || el.id,
      )
    const codes = all.filter(otp)
    const passwords = all.filter((el) => el.type === "password")
    const body = document.body.innerText
    const device =
      /approve (the |this )?(sign[ -]?in|login|request)|check your (phone|device|authenticator app)|approuvez (la |cette )?(connexion|demande)|confirmez sur votre/i.test(
        body,
      )
    const blocked = all.some(sensitive) || codes.length > 0 || device
    if (agent && blocked) return false
    const safe = (form) => {
      if (
        !form ||
        form.method !== "post" ||
        !form.isConnected ||
        (form.target && form.target !== "_self")
      )
        return false
      const url = new URL(form.action)
      return (
        url.origin === origin &&
        !url.username &&
        !url.password &&
        ![...form.elements].some(
          (el) =>
            el.hasAttribute("formaction") ||
            el.hasAttribute("formmethod") ||
            el.hasAttribute("formtarget"),
        )
      )
    }
    const submitters = (form) =>
      [...form.elements].filter(
        (el) =>
          displayed(el) &&
          (["submit", "image"].includes(el.type) ||
            (el.type === "button" &&
              /^(next|continue|sign in|log in|suivant|continuer|connexion|se connecter)$/i.test(
                (el.innerText || el.value || "").trim(),
              ))),
      )
    let filledPassword = false
    // A fresh challenge can reuse the same visible input. Keep the token
    // and its live node in Chrome's isolated world, returning only a nonce.
    const challenge = (form) => {
      globalThis.__loginChallenges ??= new WeakMap()
      const state = globalThis.__loginChallenges
      const controls = JSON.stringify(
        [...form.elements]
          .filter((el) => el.type === "hidden" || !displayed(el))
          .map((el) => [
            id(el),
            el.type,
            el.name,
            el.value,
            el.checked,
            el.disabled,
          ]),
      )
      if (state.get(form)?.controls !== controls)
        state.set(form, { controls, nonce: random() })
      return state.get(form).nonce
    }
    const formKey = (field, phase) => {
      const form = field.form
      if (!visible(field) || !exposed(field) || field.readOnly || !safe(form))
        return null
      const buttons = submitters(form)
      if (
        buttons.length > 1 ||
        buttons.some(
          (el) =>
            (visible(el) && !exposed(el)) ||
            /signup|sign up|register|forgot|reset|create account|inscri|oublié/i.test(
              el.innerText || el.value,
            ),
        )
      )
        return null
      const names = [...form.elements].filter(
        (el) =>
          el instanceof HTMLInputElement &&
          textField(el) &&
          displayed(el) &&
          !otp(el),
      )
      if (
        phase === "credentials" &&
        (names.length !== 1 ||
          !usernameField(names[0]) ||
          !exposed(names[0]) ||
          !visible(names[0]))
      )
        return null
      if (
        phase === "password" &&
        names.some((el) => !el.readOnly || !loginName || el.value !== loginName)
      )
        return null
      if (
        phase !== "code" &&
        action !== "viewer" &&
        [...form.elements].some(
          (el) =>
            el.type === "password" &&
            el.value &&
            (el !== field ||
              (action === "observe" && !checkFailure) ||
              (action === "login" && !filledPassword)),
        )
      )
        return null
      const path = new URL(form.action).pathname
      if (builtin) {
        const plan = builtin.forms[phase]
        if (
          !plan ||
          !builtin.stages.includes(phase) ||
          plan.post !== path ||
          new URL(form.action).search ||
          !builtin.posts.includes(path) ||
          buttons.length !== 1 ||
          !buttons[0].matches(plan.submit) ||
          (plan.username && names[0]?.name !== plan.username) ||
          (plan.password && field.name !== plan.password) ||
          (plan.code && field.name !== plan.code)
        )
          return null
      }
      if (route && origin === route.provider && !route.posts.includes(path))
        return null
      if (
        phase !== "code" &&
        (!/(?:^|[/_-])(?:login|log-in|sign-?in|auth|authenticate|session[s]?|connexion)(?:[./_-]|$)/i.test(
          path,
        ) ||
          /forgot|reset|register|sign[-_]?up|create.account|newsletter|subscribe|change.password/i.test(
            path + " " + form.id,
          ))
      )
        return null
      return JSON.stringify([
        phase,
        id(form),
        id(field),
        id(buttons[0]),
        buttons[0]?.type,
        buttons[0]?.name,
        buttons[0]?.value,
        names.map((el) => [
          id(el),
          el.type,
          el.name,
          el.autocomplete,
          label(el),
        ]),
        field.type,
        field.autocomplete,
        location.href,
        form.action,
        form.id,
        field.name,
        field.id,
        privateLogin ? challenge(form) : null,
      ])
    }
    const textField = (el) =>
      ["text", "email", "tel"].includes(el.type) && !sensitive(el)
    const usernameField = (el) =>
      textField(el) &&
      (el.autocomplete === "username" ||
        /^(email|username|user|login|identifier|log|user_login|user_email|phone|mobile)$/i.test(
          el.name,
        ) ||
        /\b(?:user ?name|e-?mail|phone|mobile|courriel|identifiant|téléphone)\b/i.test(
          label(el),
        ))
    const observe = () => {
      const state = (phase) => ({ phase, blocked })
      const recognized = (field, phase) => {
        const key = formKey(field, phase)
        const name =
          phase === "username"
            ? field
            : inputs.find((el) => el.form === field.form && usernameField(el))
        const email =
          name &&
          (name.type === "email" || /e-?mail|courriel/i.test(label(name)))
        const phone =
          name && (name.type === "tel" || /phone|mobile/i.test(label(name)))
        const identifier =
          email && phone
            ? "email_or_phone"
            : phone
              ? "phone"
              : email
                ? "email"
                : "username"
        return key ? { phase, blocked, key, identifier } : state("unsupported")
      }
      if (codes.length)
        return codes.length === 1 && !passwords.some((el) => !otp(el))
          ? recognized(codes[0], "code")
          : state("unknown")
      if (device)
        return state(
          !builtin || builtin.stages.includes("device")
            ? "device"
            : "unsupported",
        )
      if (passwords.length) {
        if (
          passwords.length !== 1 ||
          passwords[0].autocomplete === "new-password"
        )
          return state("unknown")
        const names = inputs.filter(
          (el) =>
            el.form === passwords[0].form &&
            !el.readOnly &&
            ["text", "tel", "email"].includes(el.type) &&
            !sensitive(el),
        )
        return names.length > 1
          ? state("unknown")
          : recognized(passwords[0], names.length ? "credentials" : "password")
      }
      if (blocked) return state("unknown")
      // Only evidence visible in the owner preview can support a review.
      const visibleText = (element) => {
        if (privateLogin && !displayed(element)) return false
        const r = element.getBoundingClientRect()
        return (
          r.width &&
          r.height &&
          r.top >= 0 &&
          r.bottom <= innerHeight &&
          r.left >= 0 &&
          r.right <= innerWidth &&
          getComputedStyle(element).visibility === "visible" &&
          element.contains(
            document.elementFromPoint(
              r.left + r.width / 2,
              r.top + r.height / 2,
            ),
          )
        )
      }
      const wp = document.querySelector("#wp-admin-bar-my-account > a")
      const logout = [...document.querySelectorAll("a,button")].some(
        (el) =>
          visible(el) &&
          /^(sign out|log out|logout|déconnexion|se déconnecter)$/i.test(
            el.innerText.trim(),
          ),
      )
      const accounts = [
        ...document.querySelectorAll(
          builtin
            ? builtin.account
            : "[data-account-name],.user-name,.username,.account-name,[rel=me],#wp-admin-bar-my-account > a",
        ),
      ]
        .filter(visibleText)
        .map((el) => el.innerText.trim())
        .filter((t) => privateLogin || (t && t.length < 160))
      if (!builtin && !accounts.length && logout && loginName) {
        for (const el of document.querySelectorAll(
          "span,p,h1,h2,b,strong,td",
        )) {
          if (
            el.innerText.trim().toLowerCase() === loginName.toLowerCase() &&
            visibleText(el)
          )
            accounts.push(el.innerText.trim())
        }
      }
      if (
        privateLogin &&
        (new Set(accounts).size > 1 ||
          accounts.some(
            (t) => !t || t.length >= 160 || /[\p{Cc}\p{Bidi_Control}]/u.test(t),
          ) ||
          (builtin && accounts.length > 1))
      )
        return { ...state("unknown"), ambiguous: true }
      if (
        accounts.length &&
        (!builtin ||
          (builtin.stages.includes("account") && accounts.length === 1)) &&
        (logout ||
          (wp &&
            visibleText(wp) &&
            /\/wp-admin\/profile\.php$/.test(new URL(wp.href).pathname)))
      )
        return {
          phase: "account",
          blocked: false,
          identity: JSON.stringify(privateLogin ? [accounts[0]] : accounts),
          url: location.href,
        }
      const names = inputs.filter(usernameField)
      if (names.length === 1 && !logout) return recognized(names[0], "username")
      // Some POSTs end with just "Welcome". They confer no authority on
      // their own, but we can try a separate read-only service page.
      if (
        privateLogin &&
        !accounts.length &&
        !logout &&
        !names.length &&
        !document.querySelector(
          "form,iframe,[role=alert],[data-login-error],#login_error,.login-error",
        )
      )
        return { ...state("unknown"), landing: true, url: location.href }
      return state("unknown")
    }
    // Only read visible error text, never a whole page or a field value.
    const failures = () => {
      const messages = new Set()
      const add = (text) => {
        if (text && messages.size < 16) messages.add(text)
      }
      const message = (el) =>
        el &&
        visible(el) &&
        el.checkVisibility({ opacityProperty: true }) &&
        !el.closest('[aria-hidden="true"]')
          ? el.innerText?.trim()
          : ""
      const forms = new Set()
      for (const field of inputs) {
        if (!otp(field) && !sensitive(field) && !usernameField(field)) continue
        if (field.form) forms.add(field.form)
        if (field.matches(":user-invalid")) add(field.validationMessage)
        if (field.getAttribute("aria-invalid") !== "true") continue
        const ids =
          field.getAttribute("aria-errormessage") ||
          field.getAttribute("aria-describedby") ||
          ""
        for (const id of ids.split(/\s+/))
          add(message(document.getElementById(id)))
      }
      // Prefer explicit login errors over generic page notifications. A
      // background alert (for example a broken image) says nothing about login.
      for (const el of document.querySelectorAll(
        "#login_error,.login-error,[data-login-error]",
      ))
        add(message(el))
      const failed =
        /(?<!\p{L})(?:incorrecte?s?|invalid(?:es?)?|wrong|failed|failure|denied|expired|too many|locked|not (?:found|recognized|registered)|does not match|try again|erroné(?:e?s?)|échec|refusée?s?|expirée?s?|trop de|verrouillée?s?|inconnue?s?|non reconnue?s?|réessayez)(?!\p{L})/iu
      const login =
        /\b(?:password|credentials|username|email|sign[ -]?in|log[ -]?in|authentication|account|code|mot de passe|identifiants?|connexion|courriel|compte|authentification)\b/i
      const lockout =
        /\b(?:too many (?:failed )?attempts|trop de tentatives)\b/i
      const specific =
        ".woocommerce-error,.alert-danger,.alert-error,.error-message,.form-error,.invalid-feedback,.validation-summary-errors,.error,.errors"
      for (const el of document.querySelectorAll(
        specific + ",[role=alert],[aria-live=assertive]",
      )) {
        const text = message(el)
        if (!text) continue
        if (
          (forms.has(el.closest("form")) &&
            (el.matches(specific) || failed.test(text))) ||
          lockout.test(text) ||
          (failed.test(text) && login.test(text))
        )
          add(text)
      }
      // Some sites return just a short sentence and no form or alert role.
      for (const el of document.querySelectorAll("p,li,span,div,h1,h2,body")) {
        if (el.childElementCount || !failed.test(el.textContent)) continue
        const text = message(el)
        if (text && text.length <= 320 && failed.test(text) && login.test(text))
          add(text)
      }
      return [...messages]
    }
    // Only explicit, visible login evidence can drive a corrective action.
    // Do not export raw site error text from the private-login protocol.
    const evidence = () => {
      const signals = new Set()
      const notices = new Set(
        document.querySelectorAll(
          "#login_error,.login-error,[data-login-error],[role=alert],[aria-live=assertive],.invalid-feedback",
        ),
      )
      for (const el of inputs) {
        if (
          el.getAttribute("aria-invalid") !== "true" ||
          !(otp(el) || sensitive(el) || usernameField(el))
        )
          continue
        const refs =
          el.getAttribute("aria-errormessage") ||
          el.getAttribute("aria-describedby")
        for (const ref of refs?.split(/\s+/) || []) {
          const note = document.getElementById(ref)
          if (note && displayed(note)) notices.add(note)
        }
      }
      const stop = (line) => {
        if (
          /\btoo many (?:failed )?(?:sign[ -]?in |login |verification )?attempts\b|trop de tentatives/i.test(
            line,
          )
        )
          return "limited"
        if (
          /\baccount (?:has been |is )?(?:temporarily )?(?:locked|blocked)\b|compte (?:est |a été )?(?:temporairement )?(?:verrouillé|bloqué)/i.test(
            line,
          )
        )
          return "locked"
        if (
          /^(?:you must (?:reset|change) your password|password reset required|réinitialisation du mot de passe requise|vous devez (?:réinitialiser|changer) votre mot de passe)/i.test(
            line,
          )
        )
          return "recovery"
        if (
          /^(?:(?:sign[ -]?in|login|approval) (?:request )?(?:was )?denied|(?:connexion|demande) refusée)/i.test(
            line,
          )
        )
          return "denied"
      }
      // Keep the first explicit stop for this document, even if the site's
      // notification disappears between two viewer polls.
      if (!globalThis.__loginStopWatch) {
        const watcher = new MutationObserver(() => {
          for (const text of document.body?.innerText.split("\n") ?? []) {
            const reason = stop(text.trim())
            if (!reason) continue
            globalThis.__loginStop = reason
            watcher.disconnect()
            return
          }
        })
        watcher.observe(document, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ["class", "hidden", "aria-hidden", "style"],
        })
        globalThis.__loginStopWatch = watcher
      }
      if (globalThis.__loginStop) return { stop: globalThis.__loginStop }
      for (const line of body.split("\n")) {
        const reason = stop(line.trim())
        if (reason) return { stop: reason }
      }
      for (const notice of notices) {
        if (!displayed(notice)) continue
        const line = notice.innerText?.trim().replace(/\s+/g, " ")
        if (!line || line.length > 320) continue
        const reason = stop(line)
        if (reason) return { stop: reason }
        const sentence = line.replace(/[.!]$/, "")
        if (
          /^(?:(?:invalid|incorrect|wrong) (?:verification |security )?code|(?:the )?(?:verification |security )?code (?:is )?(?:incorrect|invalid)|code (?:de vérification )?(?:incorrect|invalide|erroné))$/i.test(
            sentence,
          )
        )
          signals.add("invalid_code")
        if (
          /^(?:(?:the )?(?:verification |security )?code (?:\d{4,16} )?(?:has |is )?expired|code (?:de vérification )?(?:\d{4,16} )?expiré)$/i.test(
            sentence,
          )
        )
          signals.add("expired_code")
        if (
          /^(?:(?:incorrect|wrong|invalid) password|(?:the )?password (?:is )?incorrect|mot de passe (?:incorrect|invalide|erroné))$/i.test(
            sentence,
          )
        )
          signals.add("password")
        if (
          /^(?:(?:account|username|email|phone number) not (?:found|recognized)|(?:compte|identifiant|courriel) (?:inconnu|introuvable))$/i.test(
            sentence,
          )
        )
          signals.add("identifier")
        if (
          /^(?:(?:incorrect|invalid|wrong) (?:login |sign-in )?(?:credentials|(?:username|email) or password)|identifiants (?:invalides|incorrects))$/i.test(
            sentence,
          )
        )
          signals.add("credentials")
      }
      return { signals: [...signals] }
    }
    if (action === "viewer" || action === "takeEditor") {
      if (!privateLogin || agent) throw Error()
      const stop = editorStage ? undefined : evidence().stop
      if (stop) return { reason: stop }
      const seen = editorStage
        ? { phase: editorStage, identifier: editorIdentifier }
        : observe()
      const phase = seen.phase
      const controls = []
      const add = (el, role, label) => {
        if (!el || !visible(el) || !exposed(el) || el.readOnly) return
        controls.push({ el, role, label })
      }
      if (editorStage || seen.key) {
        const field =
          phase === "code"
            ? codes[0]
            : phase === "username"
              ? inputs.find(usernameField)
              : passwords[0]
        if (phase === "credentials" || phase === "username") {
          const name = inputs.find(
            (el) => el.form === field?.form && usernameField(el),
          )
          add(
            name,
            "username",
            seen.identifier === "email_or_phone"
              ? "Email or phone"
              : seen.identifier === "email"
                ? "Email"
                : seen.identifier === "phone"
                  ? "Phone"
                  : "Username",
          )
        }
        if (phase === "credentials" || phase === "password")
          add(field, "password", "Password")
        if (phase === "code") add(field, "code", "Verification code")
        if (!editorStage)
          add(
            submitters(field.form)[0],
            "button",
            phase === "username"
              ? "Continue"
              : phase === "code"
                ? "Verify code"
                : "Sign in",
          )
      }
      // Keep the complete binding in the driver's isolated world. Only a
      // random generation and fixed semantic roles leave this context.
      if (!globalThis.__viewer) {
        const state = {}
        globalThis.__viewer = state
        const invalidate = () => {
          state.key = undefined
        }
        for (const name of [
          "focusin",
          "focusout",
          "pageshow",
          "pagehide",
          "hashchange",
        ])
          window.addEventListener(name, invalidate, true)
      }
      const state = globalThis.__viewer
      const binding = JSON.stringify([
        id(document),
        location.href,
        phase,
        seen.key,
        id(document.activeElement),
        scrollX,
        scrollY,
        controls.map(({ el, role }) => [
          id(el),
          role,
          el.getBoundingClientRect().toJSON(),
        ]),
      ])
      if (state.key !== binding) {
        state.generation = random()
        state.key = binding
      }
      if (action === "takeEditor" || event) {
        if (!generation || generation !== state.generation)
          return { refused: true }
        if (action === "takeEditor") {
          if (
            !editorStage ||
            controls.length !== (editorStage === "credentials" ? 2 : 1)
          )
            return { refused: true }
          const editorValues = {}
          for (const { role, el } of controls) {
            editorValues[role] = el.value
            el.value = ""
          }
          return { editorValues }
        }
        const active = controls.findIndex(
          ({ el }) => el === document.activeElement,
        )
        const el = controls[active]?.el
        const { type, key, x, y, dy } = event
        const activate = (target) => {
          if (!target) return { refused: true }
          if (target.role === "button") target.el.click()
          else target.el.focus()
          return { ok: true }
        }
        if (type === "focus")
          return activate(controls.find((c) => id(c.el) === event.id))
        if (type === "pointer" && Number.isInteger(x) && Number.isInteger(y)) {
          const target = document.elementFromPoint(x, y)
          const hit = controls.find(({ el }) => el.contains(target))
          return hit ? activate(hit) : { ok: true }
        }
        if (
          type === "scroll" &&
          !editorStage &&
          Number.isInteger(dy) &&
          Math.abs(dy) <= 720
        ) {
          window.scrollBy(0, dy)
          return { ok: true }
        }
        if (type === "key" && (key === "Tab" || key === "Shift+Tab")) {
          const offset = key === "Tab" ? 1 : -1
          const available = controls.filter((c) => c.role !== "button")
          const i = available.findIndex((c) => c.el === el)
          return activate(
            available[(i + offset + available.length) % available.length],
          )
        }
        if (!el || !(el instanceof HTMLInputElement)) return { refused: true }
        if (type === "key" && key === "Enter" && !editorStage) {
          const buttons = submitters(el.form)
          if (!buttons.length) {
            el.form.requestSubmit()
            return { ok: true }
          }
          return activate(controls.find((c) => c.role === "button"))
        }
        // Editing the bound node in this very evaluation avoids a focus
        // race between a validation round trip and a CDP key event.
        let start = el.selectionStart ?? el.value.length,
          end = el.selectionEnd ?? start
        if (
          type === "key" &&
          ["Home", "End", "ArrowLeft", "ArrowRight"].includes(key)
        ) {
          if (el.selectionStart === null) return { ok: true }
          const pos =
            key === "Home"
              ? 0
              : key === "End"
                ? el.value.length
                : key === "ArrowLeft"
                  ? Math.max(0, start - 1)
                  : Math.min(el.value.length, end + 1)
          el.setSelectionRange(pos, pos)
          return { ok: true }
        }
        let insert = type === "paste" ? event.text : key
        if (type === "key" && (key === "Backspace" || key === "Delete")) {
          if (start === end) {
            if (key === "Backspace")
              start -= [...el.value.slice(0, start)].pop()?.length || 0
            else end += [...el.value.slice(end)][0]?.length || 0
          }
          insert = ""
        } else if (
          typeof insert !== "string" ||
          !insert ||
          insert.length > 1024 ||
          /[\p{Cc}\p{Bidi_Control}]/u.test(insert) ||
          (type !== "paste" && !(type === "key" && [...insert].length === 1))
        ) {
          return { refused: true }
        }
        const length = el.value.length + insert.length - (end - start)
        if (length > 1024 || (el.maxLength >= 0 && length > el.maxLength))
          return { refused: true }
        if (el.selectionStart !== null)
          el.setRangeText(insert, start, end, "end")
        else
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          ).set.call(
            el,
            el.value.slice(0, start) + insert + el.value.slice(end),
          )
        el.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: insert ? "insertText" : "deleteContentBackward",
          }),
        )
        return { ok: true }
      }
      return {
        generation: state.generation,
        controls: controls.map(({ el, role, label }) => {
          const r = el.getBoundingClientRect()
          const x = Math.max(0, Math.floor(r.left)),
            y = Math.max(0, Math.floor(r.top))
          return {
            id: id(el),
            role,
            label,
            focused: el === document.activeElement,
            x,
            y,
            width: Math.min(innerWidth, Math.ceil(r.right)) - x,
            height: Math.min(innerHeight, Math.ceil(r.bottom)) - y,
          }
        }),
        phase,
      }
    }
    if (action === "observe") {
      const seen = observe()
      if (privateLogin) {
        seen.evidence = evidence()
        seen.documentTime = performance.timeOrigin
      }
      if (
        !seen.blocked &&
        ["unknown", "unsupported"].includes(seen.phase) &&
        !checkFailure
      ) {
        seen.entries = []
        for (const el of document.querySelectorAll(
          "a[href],button,[role=button]",
        )) {
          const name = entryLabel(el)
          if (name)
            seen.entries.push({
              handle: id(el),
              label: name,
              href: el.href,
              target: el.target,
            })
          if (seen.entries.length >= 8) break
        }
      }
      if (unsupportedEntry && !seen.entries?.length) seen.phase = "unsupported"
      if (
        !seen.key &&
        (passwords.length > 1 ||
          codes.length > 1 ||
          inputs.filter(usernameField).length > 1)
      )
        seen.ambiguous = true
      if (!privateLogin && checkFailure && seen.phase !== "account") {
        seen.failures = failures()
        seen.documentTime = performance.timeOrigin
      }
      return seen
    }
    if (action === "guard") return blocked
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
      const seen = observe()
      const before = privateLogin && evidence()
      if (before.stop) return { reason: before.stop }
      if (
        !expected ||
        seen.key !== expected ||
        !(
          action === seen.phase ||
          (action === "login" &&
            ["credentials", "password"].includes(seen.phase))
        )
      )
        return false
      const field =
        action === "login"
          ? passwords[0]
          : action === "code"
            ? codes[0]
            : inputs.find(usernameField)
      if (!field || formKey(field, seen.phase) !== expected) return false
      const form = field.form
      const prior = {
        failures: privateLogin ? [] : failures(),
        signals: before.signals,
        documentTime: performance.timeOrigin,
      }
      if (action === "login") {
        const names = inputs.filter(
          (el) =>
            el.form === form &&
            !el.readOnly &&
            ["email", "text", "tel"].includes(el.type) &&
            !sensitive(el),
        )
        if (
          names.length > 1 ||
          inputs.filter((el) => el.type === "password").length !== 1
        )
          return false
        if (names.length) {
          fill(names[0], username)
          if (names[0].value !== username) return false
        }
      }
      if (field.form !== form || formKey(field, seen.phase) !== expected)
        return false
      const value =
        action === "login" ? password : action === "code" ? code : username
      if (privateLogin) {
        const stop = evidence().stop
        if (stop) return { reason: stop }
      }
      filledPassword = action === "login"
      fill(field, value)
      // Some sites advance on input. Do not click an old slide or a
      // replacement button. A disabled Next may enable asynchronously.
      for (let n = 0; n < 40; n++) {
        if (privateLogin) {
          const stop = evidence().stop
          if (stop) return { reason: stop }
        }
        if (!displayed(field) || !field.isConnected) return prior
        if (
          field.form !== form ||
          field.value !== value ||
          formKey(field, seen.phase) !== expected
        )
          return false
        if (
          seen.phase === "credentials" &&
          inputs.find((el) => el.form === form && usernameField(el))?.value !==
            username
        )
          return false
        const button = submitters(form)[0]
        if (!button) {
          form.requestSubmit()
          return prior
        }
        if (visible(button) && exposed(button)) {
          button.click()
          return prior
        }
        await new Promise((resolve) => setTimeout(resolve, 75))
      }
      return false
    }
    if (action === "scroll") window.scrollBy(0, dy)
    if (action === "click" || action === "type") {
      const el = document.elementFromPoint(x, y)
      if (
        !el ||
        blocked ||
        sensitive(el) ||
        otp(el) ||
        (!agent && el.closest("form, [form]"))
      )
        return false
      if (action === "click") el.click()
      else {
        if (!["text", "search", "email", "tel", "url"].includes(el.type))
          return false
        fill(el, text)
      }
    }
    return true
  }
  async function discardEditor() {
    if (!editor) return
    const { context } = editor
    editor = undefined
    await call("Target.disposeBrowserContext", { browserContextId: context })
  }

  // Blank document in a separate, network-disabled browser context. None
  // of its markup, labels, or field definitions come from the website.
  async function createEditor(stage, en, identifier, focus, username) {
    await discardEditor()
    const { browserContextId: context } = await call(
      "Target.createBrowserContext",
    )
    editor = { context, stage, identifier, expected }
    await call("Browser.setDownloadBehavior", {
      behavior: "deny",
      browserContextId: context,
    })
    const { targetId } = await call("Target.createTarget", {
      url: "about:blank",
      browserContextId: context,
    })
    const { sessionId } = await call("Target.attachToTarget", {
      targetId,
      flatten: true,
    })
    editor.target = targetId
    editor.session = sessionId
    const run = (name, params) => call(name, params, sessionId)
    await run("Network.enable")
    await run("Network.setBlockedURLs", { urls: ["*"] })
    await run("Page.enable")
    await run("Emulation.setDeviceMetricsOverride", {
      width: 480,
      height: 216,
      deviceScaleFactor: 1,
      mobile: false,
    })
    const field = (name, label) =>
      "<label>" +
      label +
      '<input type="' +
      (name === "username" ? "text" : "password") +
      '" name="' +
      name +
      '" maxlength="' +
      (name === "username" ? 254 : name === "code" ? 16 : 1024) +
      '" autocomplete="off" spellcheck="false"></label>'
    let fields = ""
    if (stage === "username" || stage === "credentials")
      fields += field(
        "username",
        identifier === "email_or_phone"
          ? en
            ? "Email or phone"
            : "Courriel ou téléphone"
          : identifier === "phone"
            ? en
              ? "Phone"
              : "Téléphone"
            : identifier === "email"
              ? en
                ? "Email"
                : "Courriel"
              : en
                ? "Email or username"
                : "Courriel ou identifiant",
      )
    if (stage === "password" || stage === "credentials")
      fields += field("password", en ? "Password" : "Mot de passe")
    if (stage === "code")
      fields = field("code", en ? "Verification code" : "Code de vérification")
    await run("Page.setDocumentContent", {
      frameId: targetId,
      html:
        '<!doctype html><meta charset="utf-8">' +
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">" +
        "<style>*{box-sizing:border-box}body{display:grid;align-content:center;background:#fff;color:#192436;margin:0;padding:10px 14px;height:216px;gap:12px;font:600 20px system-ui}input{display:block;margin-top:4px;width:100%;height:54px;padding:0 12px;font:24px system-ui;border:2px solid #63758a;border-radius:9px}input:focus{outline:3px solid #1364cd;outline-offset:1px}</style>" +
        fields,
    })
    await run("Page.bringToFront")
    await evaluate(
      ({ focus, username }) => {
        const field = document.querySelector('[name="username"]')
        if (field && username) field.value = username
        const active =
          focus === "password"
            ? document.querySelector('[name="password"]')
            : document.querySelector("input")
        active.focus()
      },
      {
        focus: stage === "credentials" ? focus : undefined,
        username:
          stage === "credentials" &&
          typeof username === "string" &&
          username.length <= 254 &&
          !/[\r\n]/.test(username)
            ? username
            : undefined,
      },
      true,
    )
  }

  const websiteState = () =>
    evaluate(interact, {
      action: "observe",
      loginName,
      checkFailure: !!submission,
    })
  const halt = (reason) => {
    blocker = blocker || reason
    proof = undefined
    return { reason: blocker, refused: true }
  }
  async function viewerCommand(cmd) {
    if (cmd.action === "discardEditor") {
      await discardEditor()
      return {}
    }
    if (external || blocker) return halt(blocker || "destination")
    const offline = cmd.manual !== true
    if (cmd.action === "editor") {
      if (
        !offline ||
        !["username", "password", "credentials", "code"].includes(cmd.stage)
      )
        return { refused: true }
      const seen = await websiteState()
      if (seen.evidence.stop) return halt(seen.evidence.stop)
      if (!expected || seen.key !== expected || seen.phase !== cmd.stage)
        return { refused: true, reason: "changed" }
      await createEditor(
        cmd.stage,
        cmd.en,
        seen.identifier,
        cmd.focus,
        cmd.username,
      )
    }
    if (offline && !editor) return { refused: true }
    if (!offline && editor) return { refused: true }
    if (cmd.action === "commitEditor") {
      if (!offline) return { refused: true }
      try {
        const seen = await websiteState()
        if (seen.evidence.stop) return halt(seen.evidence.stop)
        if (external || blocker) return halt(blocker || "destination")
        if (
          !expected ||
          expected !== editor.expected ||
          seen.key !== expected ||
          seen.phase !== editor.stage
        )
          return { refused: true, reason: "changed" }
        return await evaluate(
          interact,
          { action: "takeEditor", generation: cmd.generation },
          true,
        )
      } finally {
        await discardEditor()
      }
    }
    const read = () =>
      evaluate(interact, { action: "viewer", loginName }, offline)
    if (cmd.action === "input") {
      const result = await evaluate(
        interact,
        {
          action: "viewer",
          event: cmd.event,
          generation: cmd.generation,
          loginName,
        },
        offline,
      )
      if (result.reason) return halt(result.reason)
      if (!result.ok) return { refused: true, reason: "changed" }
      if (
        !offline &&
        (cmd.event.type === "pointer" ||
          cmd.event.type === "focus" ||
          cmd.event.key === "Enter")
      )
        await wait(90)
    }
    if (external || blocker) return halt(blocker || "destination")
    const before = await read()
    if (before.reason) return halt(before.reason)
    const { data: image } = await call(
      "Page.captureScreenshot",
      { format: "jpeg", quality: 82 },
      offline ? editor.session : session,
    )
    const after = await read()
    if (external || blocker || after.reason)
      return halt(blocker || after.reason || "destination")
    if (before.generation !== after.generation || image.length > 2_000_000)
      return { refused: true, reason: "changed" }
    return { ...after, image }
  }

  function reviewPath(here) {
    return builtin
      ? builtin.review
      : loginPath?.endsWith("/wp-login.php")
        ? loginPath.slice(0, -"wp-login.php".length) + "wp-admin/profile.php"
        : /^\/(?:account|profile|dashboard|me|my-account)\/?$/.test(
              here.pathname,
            )
          ? here.pathname
          : "/"
  }

  // Never promote the sign-in context, even for a guided submission. A
  // candidate gets one eligible cookie and no storage, history or targets.
  // Keep the original paused until the candidate can prove the same account.
  async function privateReview() {
    if (editor || external || blocker || (provider && !sealed))
      return {
        refused: true,
        reason: blocker || (external ? "destination" : "changed"),
      }
    const seen = await websiteState()
    if (seen.evidence.stop) return halt(seen.evidence.stop)
    if (seen.ambiguous) return { refused: true, reason: "changed" }
    if (
      seen.blocked ||
      seen.evidence.signals.length ||
      (seen.phase !== "account" && !seen.landing)
    )
      return { refused: true }
    const url = new URL(reviewPath(new URL(seen.url)), origin)
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return halt("destination")
    const { cookies } = await call("Storage.getCookies", { browserContextId })
    const service = cookies.filter(
      (c) =>
        c.domain === url.hostname &&
        c.secure &&
        c.httpOnly &&
        !c.partitionKey &&
        !c.partitionKeyOpaque &&
        c.path === "/" &&
        c.name.startsWith("__Host-") &&
        (!builtin || c.name === builtin.sessionCookie),
    )
    if (service.length !== 1 || !service[0].value)
      return seen.landing && !service.length
        ? { refused: true }
        : { refused: true, reason: "isolation" }
    const original = { browserContextId, tab, session }
    const { browserContextId: candidate } = await call(
      "Target.createBrowserContext",
    )
    let accepted = false
    try {
      await send("Page.setWebLifecycleState", { state: "frozen" })
      for (const s of tunnels) s.destroy()
      browserContextId = candidate
      tab = session = undefined
      await call("Browser.setDownloadBehavior", {
        behavior: "deny",
        browserContextId,
      })
      await call("Storage.setCookies", {
        browserContextId,
        cookies: [
          {
            name: service[0].name,
            value: service[0].value,
            url: origin,
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "Strict",
          },
        ],
      })
      await fresh(url.href)
      const until = Date.now() + 4500
      while (Date.now() < until) {
        await wait(180)
        if (external || blocker) return halt(blocker || "destination")
        const current = await websiteState().catch(() => null)
        if (!current) continue
        if (current.evidence.stop) return halt(current.evidence.stop)
        if (current.ambiguous) return { refused: true, reason: "changed" }
        if (
          current.blocked ||
          current.evidence.signals.length ||
          !["account", "unknown"].includes(current.phase)
        )
          return { refused: true }
        if (current.phase !== "account") continue
        if (
          (seen.identity && current.identity !== seen.identity) ||
          current.url !== url.href
        )
          return { refused: true, reason: "changed" }
        const { data: image } = await send("Page.captureScreenshot", {
          format: "jpeg",
          quality: 75,
        })
        const checked = await websiteState()
        if (external || blocker || checked.evidence.stop)
          return halt(blocker || checked.evidence.stop || "destination")
        if (
          checked.phase !== "account" ||
          checked.identity !== current.identity ||
          checked.url !== current.url ||
          checked.documentTime !== current.documentTime ||
          checked.evidence.signals.length
        )
          return { refused: true, reason: "changed" }
        const identity = accountLabel(current)
        await call("Target.disposeBrowserContext", {
          browserContextId: original.browserContextId,
        })
        accepted = true
        clean = true
        entries = []
        previous = submission = expected = undefined
        proof = current
        return { phase: "account", clean: true, identity, image }
      }
      return { refused: true }
    } finally {
      if (!accepted) {
        await call("Target.disposeBrowserContext", {
          browserContextId: candidate,
        })
        for (const s of tunnels) s.destroy()
        ;({ browserContextId, tab, session } = original)
        await send("Page.setWebLifecycleState", { state: "active" })
      }
    }
  }
  function accountLabel(seen) {
    // The owner needs the account name, even when it matches the entered
    // username. Redact only credential/code echoes on this protected surface.
    return privateError(JSON.parse(seen.identity)[0], true).slice(0, 160)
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
  let external = false
  const secrets = new Set()
  // Private sign-in retains only keyed fingerprints for the short-lived
  // echo guard. Never keep a password or code in the shared browser state.
  const { createHmac, randomBytes } = require("node:crypto")
  const secretKey = randomBytes(32)
  const fingerprints = new Map()
  const fingerprint = (text) =>
    createHmac("sha256", secretKey).update(text).digest("hex")
  function rememberSecret(value) {
    if (!privateLogin) return secrets.add(value)
    for (const text of [
      value,
      normalize(value),
      JSON.stringify(value).slice(1, -1),
    ]) {
      if (!text) continue
      if (text.length > 6144 || fingerprints.size >= 32) throw Error()
      if (!fingerprints.has(text.length))
        fingerprints.set(text.length, new Set())
      const set = fingerprints.get(text.length)
      if (set.size >= 32) throw Error()
      set.add(fingerprint(text))
    }
  }
  function echoesSecret(text) {
    for (const [len, set] of fingerprints) {
      for (let i = 0; i + len <= text.length; ++i) {
        if (set.has(fingerprint(text.slice(i, i + len)))) return true
      }
    }
    return false
  }
  let entries = []
  let submission, codeError
  // The owner may see a site's message. Strip echoed credentials before
  // sending it out of private Chrome, including on subsequent observations.
  const normalize = (text) =>
    text.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, " ").trim()
  function privateError(message, identity = false) {
    let text = normalize(message)
    if (privateLogin && echoesSecret(text)) throw Error()
    for (const value of [...secrets, identity ? undefined : loginName]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)) {
      const secret = normalize(value)
      if (secret) text = text.replaceAll(secret, "•••")
    }
    return text.slice(0, 320)
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const cmd = JSON.parse(line)
    if (cmd.privateLogin === true) privateLogin = true
    const reply = (value) =>
      console.log(JSON.stringify({ ...value, requestId: cmd.requestId }))
    const discovery = ["discover", "enter", "verify"].includes(cmd.action)
    if (cmd.action === "discover") cmd.action = "open"
    let filled = false
    try {
      if (privateLogin && cmd.agent && !shared) throw Error()
      if (!cmd.agent && cmd.action === "open" && privateLogin) {
        builtin = cmd.builtin
        if (
          builtin &&
          (builtin.origin !== cmd.origin || builtin.path !== cmd.path)
        )
          throw Error()
      }
      if (
        [
          "frame",
          "editor",
          "input",
          "commitEditor",
          "discardEditor",
          "manualReview",
        ].includes(cmd.action) ||
        (privateLogin && cmd.action === "review")
      ) {
        if (!privateLogin || cmd.agent || shared) throw Error()
        proof = undefined
        reply(
          cmd.action === "manualReview" || cmd.action === "review"
            ? await privateReview()
            : await viewerCommand(cmd),
        )
        continue
      }
      if (privateLogin && (blocker || external)) {
        reply(halt(blocker || "destination"))
        continue
      }
      if (cmd.password) rememberSecret(cmd.password)
      if (cmd.code) rememberSecret(cmd.code)
      if (cmd.action === "open") {
        origin = cmd.origin
        loginPath = cmd.path
      }
      if (cmd.username) loginName = cmd.username
      if (cmd.action === "confirm") {
        const current = await evaluate(interact, {
          action: "observe",
          loginName,
        })
        const confirmed =
          (!provider || sealed) &&
          !!proof &&
          clean &&
          current.phase === "account" &&
          !current.evidence?.stop &&
          (!privateLogin ||
            (!current.evidence.signals.length &&
              !external &&
              !blocker &&
              current.documentTime === proof.documentTime)) &&
          current.identity === proof.identity &&
          current.url === proof.url
        proof = undefined
        if (confirmed) {
          shared = true
          await discardPrevious()
          loginName = undefined
        }
        reply({ confirmed })
        continue
      }
      proof = undefined
      external = false
      if (["open", "navigate", "review"].includes(cmd.action)) {
        submission = undefined
        codeError = undefined
        const review = cmd.action === "review"
        // Never replay a POST or an arbitrary redirect URL in the fresh tab.
        let path = cmd.path || "/"
        if (review && provider && !sealed) throw Error()
        if (review) {
          const { frameTree } = await send("Page.getFrameTree")
          const here = new URL(frameTree.frame.url)
          if (here.origin !== origin) throw Error()
          path = reviewPath(here)
          await discardPrevious()
        }
        const url = new URL(path, origin)
        if (url.origin !== origin || url.username || url.password) throw Error()
        await fresh(url.href, review)
        clean = review
      } else if (cmd.action === "back" && previous) {
        await call("Target.closeTarget", { targetId: tab })
        ;({ session, tab } = previous)
        previous = undefined
        clean = false
      } else if (cmd.action !== "read" && cmd.action !== "verify") {
        if (cmd.action === "enter") {
          const info = entries.find((e) => e.handle === cmd.handle)
          entries = []
          if (!info) throw Error()
          expected = info
          if (
            route &&
            info.href &&
            new URL(info.href).origin === route.provider &&
            !sealed
          ) {
            provider = true
            state = new URL(info.href).searchParams.get("state")
            popupExpected = info.target === "_blank"
            await call("Target.setAutoAttach", {
              autoAttach: true,
              waitForDebuggerOnStart: true,
              flatten: true,
              filter: [{ type: "page" }, { exclude: true }],
            })
          }
        }
        if (provider && ["login", "code"].includes(cmd.action))
          submittedProvider = true
        const dispatched = await evaluate(interact, {
          ...cmd,
          expected,
          loginName,
        })
        if (dispatched?.reason) {
          reply(halt(dispatched.reason))
          continue
        }
        if (!dispatched) {
          reply({ refused: true })
          continue
        }
        filled = cmd.action === "login"
        if (filled || cmd.action === "code" || cmd.action === "username") {
          submission = { ...dispatched, action: cmd.action }
          clean = false
        }
      }
      if (cmd.action !== "read" && cmd.action !== "verify")
        await wait(discovery ? 350 : 1100)
      if (external) throw Error()
      if (provider && !sealed) {
        if (popupExpected) throw Error()
        if (popup) {
          session = popup.session
          tab = popup.tab
        }
        if (returned) {
          await isolateReturn()
          await wait(600)
        } else if (origin !== route.provider) throw Error()
      }
      if (cmd.agent && (await evaluate(interact, { action: "guard" })))
        throw Error()
      const result = cmd.agent ? await evaluate(view, { agent: true }) : {}
      if (!cmd.agent) {
        const sample = () =>
          evaluate(interact, {
            action: "observe",
            loginName,
            checkFailure: !!submission,
          })
        let seen = await sample()
        if (discovery || seen.key) {
          const deadline = Date.now() + (discovery ? 3600 : 850)
          for (;;) {
            await wait(140)
            const next = await sample()
            const stable =
              (seen.key && seen.key === next.key) ||
              (seen.entries?.length &&
                JSON.stringify(seen.entries) === JSON.stringify(next.entries))
            seen = next
            if (stable) break
            if (Date.now() >= deadline) {
              if (seen.key || seen.entries?.length) throw Error()
              break
            }
          }
        }
        if (cmd.action === "verify" && (!expected || seen.key !== expected))
          throw Error()
        expected = seen.key
        if (external) throw Error()
        if (discovery) {
          entries = seen.entries ?? []
          result.entries = entries.map(({ handle, label }) => ({
            handle,
            label,
          }))
          result.ambiguous = seen.ambiguous
        }
        result.identifier = seen.identifier
        result.recipient = origin
        result.phase =
          provider && !sealed && seen.phase === "account"
            ? "unknown"
            : seen.phase
        if (privateLogin) {
          if (seen.evidence.stop || blocker) {
            reply(halt(blocker || seen.evidence.stop))
            continue
          }
          const signals = seen.evidence.signals
          if (
            submission &&
            signals.length === 1 &&
            seen.phase !== "account" &&
            (!submission.signals.includes(signals[0]) ||
              seen.documentTime !== submission.documentTime)
          ) {
            const reason = signals[0]
            if (
              submission.action === "code" &&
              seen.phase === "code" &&
              ["invalid_code", "expired_code"].includes(reason)
            )
              result.reason = reason
            if (
              (submission.action === "login" &&
                ["identifier", "password", "credentials"].includes(reason)) ||
              (submission.action === "username" && reason === "identifier")
            ) {
              result.reason = reason
              result.phase = "rejected"
            }
          }
          if (seen.phase === "account" && clean)
            result.identity = accountLabel(seen)
          if (
            discovery &&
            !builtin &&
            !route &&
            seen.key &&
            ["password", "code"].includes(seen.phase) &&
            !seen.ambiguous &&
            !external
          )
            result.manualSafe = true
        } else if (
          submission &&
          seen.failures?.length &&
          (seen.phase !== "code" || submission.action === "code")
        ) {
          // Ignore pre-existing banners without letting them hide a new error.
          const failure = seen.failures.find(
            (text) =>
              !submission.failures.includes(text) ||
              (seen.phase === "code" &&
                text === codeError &&
                submission.documentTime !== seen.documentTime),
          )
          if (failure) {
            result.siteError = privateError(failure)
            if (seen.phase === "code") codeError = failure
            else result.phase = "rejected"
          } else if (
            seen.phase === "code" &&
            codeError &&
            seen.failures.includes(codeError)
          ) {
            // A site can reuse an identical inline error for a second bad
            // code. Allow the old message time to disappear on success.
            result.repeatedCodeError = privateError(codeError)
          }
        }
        result.blocked = seen.blocked
        result.clean = clean
        result.canBack = !!previous
        if (seen.phase === "account" && clean) proof = seen
        result.image = (
          await send("Page.captureScreenshot", { format: "jpeg", quality: 75 })
        ).data
      }
      if (
        cmd.agent &&
        (privateLogin
          ? echoesSecret(JSON.stringify(result))
          : [...secrets].some((value) =>
              JSON.stringify(result).includes(
                JSON.stringify(value).slice(1, -1),
              ),
            ))
      )
        throw Error()
      reply(result)
    } catch {
      if (previous && !cmd.agent && cmd.action === "review") {
        await call("Target.closeTarget", { targetId: tab }).catch(() => {})
        ;({ session, tab } = previous)
        previous = undefined
        clean = false
        reply({ restored: true })
      } else
        reply({
          unavailable: true,
          filled,
          external,
          ...(privateLogin && (external || blocker)
            ? { reason: blocker || "destination" }
            : {}),
        })
    }
  }
  process.exit(0)
}
main().catch(() => process.exit(1))
