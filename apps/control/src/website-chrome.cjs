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
      if (msg.method === "Fetch.requestPaused") {
        const { requestId, request } = msg.params
        const dest = new URL(request.url)
        let permit = dest.origin === origin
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
    clean = false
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
    await configureCall("Fetch.enable", {
      patterns: route ? [{}] : [{ resourceType: "Document" }],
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
      awaitPromise: true,
      userGesture: args.action === "enter",
      expression:
        "(" +
        fn.toString() +
        ")(" +
        JSON.stringify({ ...args, origin, route }) +
        ")",
    })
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
  }) {
    if (location.origin !== origin || !isSecureContext || window !== top)
      throw Error()
    // Isolated-world handles bind a snapshot to these exact live nodes.
    globalThis.__loginNodes ??= new WeakMap()
    const ids = globalThis.__loginNodes
    const id = (el) => {
      if (!el) return null
      if (!ids.has(el)) ids.set(el, crypto.randomUUID())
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
      if (route && origin === route.provider && !route.posts.includes(path))
        return null
      if (
        phase !== "code" &&
        (!/(?:^|[\/_-])(?:login|log-in|sign-?in|auth|authenticate|session[s]?|connexion)(?:[.\/_-]|$)/i.test(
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
      if (device) return state("device")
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
          "[data-account-name],.user-name,.username,.account-name,[rel=me],#wp-admin-bar-my-account > a",
        ),
      ]
        .filter(visibleText)
        .map((el) => el.innerText.trim())
        .filter((t) => t && t.length < 160)
      if (!accounts.length && logout && loginName) {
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
        accounts.length &&
        (logout ||
          (wp &&
            visibleText(wp) &&
            /\/wp-admin\/profile\.php$/.test(new URL(wp.href).pathname)))
      )
        return {
          phase: "account",
          blocked: false,
          identity: JSON.stringify(accounts),
          url: location.href,
        }
      const names = inputs.filter(usernameField)
      if (names.length === 1 && !logout) return recognized(names[0], "username")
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
    if (action === "observe") {
      const seen = observe()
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
      if (checkFailure && seen.phase !== "account") {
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
        failures: failures(),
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
      filledPassword = action === "login"
      fill(field, value)
      // Some sites advance on input. Do not click an old slide or a
      // replacement button. A disabled Next may enable asynchronously.
      for (let n = 0; n < 40; n++) {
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
  let entries = []
  let submission, codeError
  // The owner may see a site's message. Strip echoed credentials before
  // sending it out of private Chrome, including on subsequent observations.
  const normalize = (text) =>
    text.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, " ").trim()
  function privateError(message) {
    let text = normalize(message)
    for (const value of [...secrets, loginName]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)) {
      const secret = normalize(value)
      if (secret) text = text.replaceAll(secret, "•••")
    }
    return text.slice(0, 320)
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const cmd = JSON.parse(line)
    const reply = (value) =>
      console.log(JSON.stringify({ ...value, requestId: cmd.requestId }))
    const discovery = ["discover", "enter", "verify"].includes(cmd.action)
    if (cmd.action === "discover") cmd.action = "open"
    let filled = false
    try {
      if (cmd.password) secrets.add(cmd.password)
      if (cmd.code) secrets.add(cmd.code)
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
          current.identity === proof.identity &&
          current.url === proof.url
        proof = undefined
        if (confirmed) {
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
          path = loginPath?.endsWith("/wp-login.php")
            ? loginPath.slice(0, -"wp-login.php".length) +
              "wp-admin/profile.php"
            : /^\/(?:account|profile|dashboard|me|my-account)\/?$/.test(
                  here.pathname,
                )
              ? here.pathname
              : "/"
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
        if (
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
        [...secrets].some((value) =>
          JSON.stringify(result).includes(JSON.stringify(value).slice(1, -1)),
        )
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
      } else reply({ unavailable: true, filled, external })
    }
  }
  process.exit(0)
}
main().catch(() => process.exit(1))
