import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import type { Root } from "react-dom/client"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) {
  GlobalRegistrator.register({ url: "https://bot.example/automations" })
}
const { createRoot } = await import("react-dom/client")
const { default: AccessibleDialog } = await import("../AccessibleDialog")
const { dirtyForms } = await import("../dirty-form")
const { registerUiFrame, unregisterUiFrame } = await import("./frames")
const {
  checkCompanionThreadBoundary,
  classifyActionRisk,
  isBlockedRoute,
  isPluginRouteForbidden,
  resetGuardrailRateLimits,
} = await import("./guardrails")
const { UiControlBanner, UiControlOverlays } = await import("./overlay")
const { uiController } = await import("./runtime")
const { trustedClick } = await import("../test-trusted")

let root: Root | null = null
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
})

afterAll(() => {
  if (root) {
    act(() => root?.unmount())
    root = null
  }
  if (registeredHere) GlobalRegistrator.unregister()
})

beforeEach(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "https://bot.example/automations" })
  }
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  if (root) {
    act(() => root?.unmount())
    root = null
  }
  history.replaceState(null, "", "/automations")
  document.body.innerHTML = ""
  container = document.createElement("div")
  document.body.appendChild(container)
  dirtyForms.reset()
  resetGuardrailRateLimits()
  sessionStorage.clear()
})

function makeHost(overrides: Partial<Parameters<typeof uiController.bindHost>[0]> = {}) {
  return {
    userId: "u-test",
    language: "en" as const,
    mobile: false,
    splitOpen: false,
    focusPane: 1 as const,
    setFocusPane: () => {},
    navigatePrimary: (p: string) => {
      history.pushState(null, "", p)
      return true
    },
    navigateSecondary: () => true,
    openSplitSecondary: () => true,
    historyWithBypass: () => {},
    isTourActive: () => false,
    ...overrides,
  }
}

describe("UI Control guardrails, protected surfaces, and overlay", () => {
  test("default-deny route policy and plugin/companion boundaries", () => {
    for (const blocked of [
      "/login",
      "/setup",
      "/?setup=1",
      "/admin",
      "/admin?tab=team",
      "/chat/../admin",
      "/chat/%2e%2e/admin",
      "/\\admin",
      "/config/account",
      "/config/security",
      "/config/keys",
      "/config/providers",
      "/config/plugins",
      "/config/mcp",
      "/config/sandbox",
      "/config/backup",
      "/config/workers",
      "/config?tab=workers",
      "/config/endpoints",
      "/providers",
    ]) {
      expect(isBlockedRoute(blocked)).toBe(true)
    }
    expect(isBlockedRoute("/automations")).toBe(false)
    expect(isBlockedRoute("/config/voice")).toBe(false)

    // Strict plugin allowlist blocks cross-plugin `:tab` AND `/tab` routes
    expect(isPluginRouteForbidden("/projects", "stock", "read")).toBe("blocked_route")
    expect(isPluginRouteForbidden("/automations", "stock", "act")).toBe("blocked_route")
    expect(isPluginRouteForbidden("/other:home", "stock", "read")).toBe("cross_plugin_forbidden")
    expect(isPluginRouteForbidden("/other/home", "stock", "read")).toBe("cross_plugin_forbidden")
    expect(isPluginRouteForbidden("/stock/home", "stock", "read")).toBeNull()
    expect(isPluginRouteForbidden("/stock:home", "stock", "act")).toBeNull()
    expect(isPluginRouteForbidden("/chat", "stock", "read", false)).toBe("blocked_route")
    expect(isPluginRouteForbidden("/chat", "stock", "read", true)).toBeNull()
    expect(isPluginRouteForbidden("/chat", "stock", "act", true)).toBe("blocked_route")

    // Companion single-thread boundary (including /chat with no ?thread=)
    expect(
      checkCompanionThreadBoundary(
        { kind: "companion", id: "c", label: "Laya", allowThread: false },
        "/chat",
      ),
    ).toBe("blocked_route")
    expect(
      checkCompanionThreadBoundary(
        { kind: "companion", id: "c", label: "Laya", allowThread: true, companionThreadId: "ses_1" },
        "/chat?thread=ses_2",
      ),
    ).toBe("confirm_thread_switch")
    expect(
      checkCompanionThreadBoundary(
        { kind: "companion", id: "c", label: "Laya", allowThread: true, companionThreadId: "ses_1" },
        "/chat",
      ),
    ).toBe("confirm_thread_switch")
  })

  test("structural confirmation covers /config/*, /automations, FR+EN destructive verbs, and plugin scroll", () => {
    const btn = document.createElement("button")
    btn.textContent = "Supprimer"
    const r1 = classifyActionRisk(
      "/apps",
      btn,
      { kind: "click", targetId: "n1" },
      { kind: "agent", id: "u1", label: "Agent" },
    )
    expect(r1.needsConfirm).toBe(true)
    expect(r1.risk).toBe("destructive")

    const sw = document.createElement("input")
    sw.type = "checkbox"
    const r2 = classifyActionRisk(
      "/config/voice",
      sw,
      { kind: "click", targetId: "n2" },
      { kind: "agent", id: "u1", label: "Agent" },
    )
    expect(r2.needsConfirm).toBe(true)

    const pluginScroll = classifyActionRisk(
      "/apps",
      null,
      { kind: "scroll", direction: "down" },
      { kind: "plugin", id: "stock", pluginId: "stock", label: "Plugin" },
    )
    expect(pluginScroll.needsConfirm).toBe(true)
  })

  test("AccessibleDialog uiProtected places data-ob-ui-protected on the dialog paper", () => {
    root = createRoot(container)
    act(() => {
      root!.render(
        <AccessibleDialog open uiProtected aria-label="Secret vault" onClose={() => {}}>
          <div>Protected body</div>
        </AccessibleDialog>,
      )
    })
    const paper = document.querySelector('[role="dialog"][data-ob-ui-protected="true"]')
    expect(paper).not.toBeNull()
  })

  test("confirmation focuses Deny, rejects synthetic clicks, auto-holds after 2 denials, and Activity popover does not self-block", async () => {
    const main = document.createElement("main")
    main.id = "ob-main"
    main.innerHTML = `<button id="del">Delete job</button>`
    let clicked = 0
    main.querySelector("#del")!.addEventListener("click", () => {
      clicked += 1
    })
    document.body.appendChild(main)

    const unbind = uiController.bindHost(makeHost())
    root = createRoot(container)
    act(() => {
      root!.render(
        <>
          <UiControlBanner language="en" />
          <UiControlOverlays language="en" />
        </>,
      )
    })

    try {
      let readRes!: Record<string, unknown>
      await act(async () => {
        readRes = await uiController.runLocal(
          { kind: "agent", id: "u-test", label: "Agent" },
          "read",
          { pane: "primary" },
        )
      })
      const targetId = (readRes.elements as { id: string }[])[0].id

      // 1st destructive attempt -> Deny is default focused, synthetic click on Allow ignored
      let p1!: Promise<Record<string, unknown>>
      await act(async () => {
        p1 = uiController.runLocal(
          { kind: "agent", id: "u-test", label: "Agent" },
          "act",
          { pane: "primary", action: { kind: "click", targetId } },
        )
        await new Promise((r) => setTimeout(r, 20))
      })
      const allowBtn = Array.from(document.querySelectorAll("button")).find(
        (b) => b.textContent === "Allow once",
      )!
      const denyBtn = Array.from(document.querySelectorAll("button")).find(
        (b) => b.textContent === "Deny",
      )!
      expect(allowBtn).toBeTruthy()
      expect(denyBtn).toBeTruthy()
      expect(document.activeElement).toBe(denyBtn)

      act(() => {
        allowBtn.click()
      })
      expect(uiController.snapshot().pendingConfirm).not.toBeNull()

      let r1!: Record<string, unknown>
      await act(async () => {
        trustedClick(denyBtn)
        r1 = await p1
      })
      expect((r1.action as { reason?: string }).reason).toBe("confirmation_denied")
      expect(clicked).toBe(0)

      // Opening Activity popover (role="region") must NOT block subsequent reads!
      const actBtn = Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.startsWith("Activity"),
      )!
      act(() => trustedClick(actBtn))
      expect(document.querySelector('.ob-uc-activity[role="region"]')).not.toBeNull()
      let readWithActivity!: Record<string, unknown>
      await act(async () => {
        readWithActivity = await uiController.runLocal(
          { kind: "agent", id: "u-test", label: "Agent" },
          "read",
          { pane: "primary" },
        )
      })
      expect(readWithActivity.blocked).not.toBe(true)

      // 2nd denial auto-engages Hold!
      let p2!: Promise<Record<string, unknown>>
      await act(async () => {
        p2 = uiController.runLocal(
          { kind: "agent", id: "u-test", label: "Agent" },
          "act",
          { pane: "primary", action: { kind: "click", targetId } },
        )
        await new Promise((r) => setTimeout(r, 20))
      })
      const denyBtn2 = Array.from(document.querySelectorAll("button")).find(
        (b) => b.textContent === "Deny",
      )!
      await act(async () => {
        trustedClick(denyBtn2)
        await p2
      })
      expect(uiController.snapshot().held).toBe(true)
      // Held banner omits broken Dismiss button and keeps Resume
      const heldButtons = Array.from(document.querySelectorAll(".ob-uc-banner button")).map(
        (b) => b.textContent,
      )
      expect(heldButtons).toContain("Resume")
      expect(heldButtons).not.toContain("Dismiss")

      // Subsequent mutation refused with held
      let r3!: Record<string, unknown>
      await act(async () => {
        r3 = await uiController.runLocal(
          { kind: "agent", id: "u-test", label: "Agent" },
          "act",
          { pane: "primary", action: { kind: "click", targetId } },
        )
      })
      expect(r3.code).toBe("held")

      // Resume & trusted Allow succeeds
      act(() => uiController.setHold(false))
      let p4!: Promise<Record<string, unknown>>
      await act(async () => {
        p4 = uiController.runLocal(
          { kind: "agent", id: "u-test", label: "Agent" },
          "act",
          { pane: "primary", action: { kind: "click", targetId } },
        )
        await new Promise((r) => setTimeout(r, 20))
      })
      const allowBtn4 = Array.from(document.querySelectorAll("button")).find(
        (b) => b.textContent === "Allow once",
      )!
      await act(async () => {
        trustedClick(allowBtn4)
        await p4
      })
      expect(clicked).toBe(1)
    } finally {
      act(() => unbind())
    }
  })

  test("enforces TOCTOU label/role check, pre-click & post-action blocked routes, wait guard, cross-pane key block, and voice timing", async () => {
    history.replaceState(null, "", "/apps")
    const main = document.createElement("main")
    main.id = "ob-main"
    main.innerHTML = `
      <button id="save">Save</button>
      <a id="badlink" href="/config/keys">Keys</a>
      <button id="sneaky">Open secret</button>
    `
    const main2 = document.createElement("main")
    main2.id = "ob-main-2"
    main2.innerHTML = `<input id="p2-input" value="hello" />`
    document.body.append(main, main2)

    main.querySelector("#sneaky")!.addEventListener("click", () => {
      history.pushState(null, "", "/config/account")
      main.innerHTML = `<p>SECRET_2FA_SEED_SHOULD_NOT_LEAK</p>`
    })

    const unbind = uiController.bindHost(makeHost({ splitOpen: true }))
    try {
      const readRes = await uiController.runLocal(
        { kind: "agent", id: "u-test", label: "Agent" },
        "read",
        { pane: "primary" },
      )
      const els = readRes.elements as { id: string; label: string }[]
      const saveId = els.find((e) => e.label === "Save")!.id
      const badLinkId = els.find((e) => e.label === "Keys")!.id
      const sneakyId = els.find((e) => e.label === "Open secret")!.id

      // Pre-click link guard refuses link to /config/keys
      const badLinkRes = await uiController.runLocal(
        { kind: "agent", id: "u-test", label: "Agent" },
        "act",
        { pane: "primary", action: { kind: "click", targetId: badLinkId } },
      )
      expect(badLinkRes.blocked).toBe(true)
      expect((badLinkRes.action as { reason?: string }).reason).toBe("blocked_route")

      // Cross-pane key injection: focus is in #ob-main-2 while targeting primary pane -> refused!
      ;(main2.querySelector("#p2-input") as HTMLInputElement).focus()
      const crossKey = await uiController.runLocal(
        { kind: "agent", id: "u-test", label: "Agent" },
        "act",
        { pane: "primary", action: { kind: "key", key: "Enter" } },
      )
      expect((crossKey.action as { dispatch?: string }).dispatch).toBe("not_sent")
      expect((crossKey.action as { reason?: string }).reason).toBe("missing_target")

      // TOCTOU: mutating label in-place while confirmation is open -> target_changed!
      const pToctou = uiController.runLocal(
        { kind: "agent", id: "u-test", label: "Agent" },
        "act",
        { pane: "primary", action: { kind: "click", targetId: saveId } },
      )
      await new Promise((r) => setTimeout(r, 20))
      const pending = uiController.snapshot().pendingConfirm!
      expect(pending).not.toBeNull()

      // Voice pre-dialog speech (speechStartedAt BEFORE dialog opened) must be rejected!
      const unbindVoice = uiController.bindVoiceBridge({
        isListening: () => true,
        isSpeaking: () => false,
        lastSpokeEndedAt: () => 0,
      })
      const preSpeechOk = await uiController.handleCompanionUserTranscript("Yes go ahead", 1)
      expect(preSpeechOk).toBe(false)
      unbindVoice()

      // Mutate button text from "Save" -> "Delete everything"
      main.querySelector("#save")!.textContent = "Delete everything"
      uiController.resolveConfirmation(pending.id, "allow")
      const toctouRes = await pToctou
      expect((toctouRes.action as { reason?: string }).reason).toBe("target_changed")

      // Post-action blocked-route check: clicking #sneaky navigates to /config/account -> DOM NOT scraped!
      const sneakyRes = await uiController.runLocal(
        { kind: "agent", id: "u-test", label: "Agent" },
        "act",
        { pane: "primary", action: { kind: "click", targetId: sneakyId } },
      )
      expect(sneakyRes.blocked).toBe(true)
      expect(sneakyRes.route).toBe("/config/account")
      expect(sneakyRes.text).toBe("")
      expect(sneakyRes.elements).toEqual([])

      // Wait aborts immediately if route becomes blocked mid-wait
      history.replaceState(null, "", "/apps")
      const waitP = uiController.runLocal(
        { kind: "agent", id: "u-test", label: "Agent" },
        "wait",
        { pane: "primary", name: "Never appears", timeoutMs: 3000 },
      )
      setTimeout(() => {
        history.pushState(null, "", "/config/account")
      }, 60)
      const waitRes = await waitP
      expect(waitRes.matched).toBe(false)
      expect(waitRes.code).toBe("blocked_route")

      // Plugin encoded ?%73plit= injection refused & state redacts blocked routes
      history.replaceState(null, "", "/config/account")
      const pluginState = await uiController.runLocal(
        { kind: "plugin", id: "stock", pluginId: "stock", label: "Plugin · Stock" },
        "state",
      )
      expect(pluginState.primaryRoute).toBe("[blocked]")

      history.replaceState(null, "", "/apps")
      const badSplitNav = await uiController.runLocal(
        { kind: "plugin", id: "stock", pluginId: "stock", label: "Plugin · Stock" },
        "navigate",
        { path: "/apps?%73plit=/admin" },
      )
      expect(badSplitNav.blocked).toBe(true)
    } finally {
      unbind()
    }
  })

  test("--frame act enforces confirmation and --frame wait polls the iframe", async () => {
    history.replaceState(null, "", "/stock:app")
    const main = document.createElement("main")
    main.id = "ob-main"
    const iframe = document.createElement("iframe")
    Object.defineProperty(iframe, "isConnected", { value: true, configurable: true })
    document.body.appendChild(main)

    const ch = new MessageChannel()
    const frameId = "stock:grant1"
    let frameActCalls = 0
    ch.port2.onmessage = (ev: MessageEvent) => {
      const { token, op } = ev.data
      if (op === "rect") {
        ch.port2.postMessage({
          source: "open-bot-frame",
          type: "ob-ui-frame-reply",
          token,
          receipt: { found: true, rect: [10, 10, 80, 30], label: "Delete portfolio", role: "button" },
        })
      } else if (op === "read") {
        ch.port2.postMessage({
          source: "open-bot-frame",
          type: "ob-ui-frame-reply",
          token,
          receipt: { elements: [{ id: "n1", label: "Ready badge", role: "button" }], text: "Ready badge" },
        })
      } else if (op === "act") {
        frameActCalls += 1
        ch.port2.postMessage({
          source: "open-bot-frame",
          type: "ob-ui-frame-reply",
          token,
          receipt: {
            action: { dispatch: "acknowledged", verification: "observed_change", changes: ["content"], coverage: "bounded" },
          },
        })
      }
    }
    registerUiFrame({
      id: frameId,
      pluginId: "stock",
      title: "Stock",
      pane: "primary",
      element: iframe,
      port: ch.port1,
      grant: "grant1",
    })
    const unbind = uiController.bindHost(makeHost())
    try {
      // --frame wait polls the iframe!
      const wRes = await uiController.runLocal(
        { kind: "agent", id: "u-test", label: "Agent" },
        "wait",
        { frame: true, name: "Ready badge", timeoutMs: 2000 },
      )
      expect(wRes.matched).toBe(true)
      expect(wRes.untrustedFrame).toBe(true)

      // --frame destructive act MUST ask confirmation before forwarding to iframe!
      const actP = uiController.runLocal(
        { kind: "agent", id: "u-test", label: "Agent" },
        "act",
        { frame: true, action: { kind: "click", targetId: "n1" } },
      )
      await new Promise((r) => setTimeout(r, 30))
      const confirm = uiController.snapshot().pendingConfirm
      expect(confirm).not.toBeNull()
      expect(confirm!.summary).toContain("Delete portfolio")
      expect(frameActCalls).toBe(0)
      uiController.resolveConfirmation(confirm!.id, "deny")
      const denied = await actP
      expect((denied.action as { reason?: string }).reason).toBe("confirmation_denied")
      expect(frameActCalls).toBe(0)
    } finally {
      unregisterUiFrame(frameId)
      ch.port2.close()
      unbind()
    }
  })

  test("respects dirtyForms and active Guided Tour", async () => {
    let tourActive = false
    const unbind = uiController.bindHost(
      makeHost({ userId: "u-test-2", isTourActive: () => tourActive }),
    )
    try {
      const sym = Symbol("dirty")
      dirtyForms.mark(sym)
      const dirtyRes = await uiController.runLocal(
        { kind: "agent", id: "u-test-2", label: "Agent" },
        "navigate",
        { path: "/apps" },
      )
      expect((dirtyRes.navigation as { reason?: string }).reason).toBe("dirty_form")
      dirtyForms.clear(sym)

      tourActive = true
      const tourRes = await uiController.runLocal(
        { kind: "agent", id: "u-test-2", label: "Agent" },
        "navigate",
        { path: "/apps" },
      )
      expect(tourRes.code).toBe("tour_active")
    } finally {
      unbind()
    }
  })
})
