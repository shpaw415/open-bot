import { afterAll, afterEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act, useContext, useRef } from "react"
import {
  DashboardContext,
  DashboardHost,
  type DashboardCoordinator,
  useDashboardChat,
} from "./dashboard-host"
import { useDashboardFrame } from "./dashboard-frame"
import type { DashboardChat } from "./dashboard-chat"
import type { InstalledPluginInfo } from "./plugin-ui"
import type { PluginTab } from "./plugin-tabs"
import { trustedClick } from "./test-trusted"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")
const orig = globalThis.fetch
const tab = {
  pluginId: "tools",
  installId: "i",
  frameRevision: "r",
} as PluginTab
const plugin = {
  id: "i",
  pluginId: "tools",
  frameRevision: "r",
  enabled: true,
  name: "Voice",
  manifest: {
    permissions: { dashboardActions: ["open.chat", "chat.dictate"] },
  },
} as InstalledPluginInfo
const div = document.createElement("div")
document.body.append(div)
const root = createRoot(div)
let host: DashboardCoordinator
let calls = 0
let outcome: "completed" | "dirty_form" = "completed"
let starts = 0
let cancellations = 0
let stop = 0
let visible = true
const chat: DashboardChat = {
  thread: "chat",
  element: () => div,
  messages: () => [],
  prepare() {
    return {
      valid: () => true,
      start(signal) {
        starts++
        signal.addEventListener("abort", () => cancellations++)
        return { stop: () => stop++, done: new Promise(() => {}) }
      },
    }
  },
}
function Probe({ attached }: { attached: boolean }) {
  host = useContext(DashboardContext)!
  useDashboardChat(attached ? chat : null)
  const frame = useRef<HTMLIFrameElement>(null)
  useDashboardFrame(frame, "/api/pages/_frame/exact/", false, tab, "me", true)
  return (
    <div
      title="example"
      ref={(element) => {
        frame.current = element as HTMLIFrameElement | null
        if (element)
          Object.defineProperty(element, "contentWindow", {
            configurable: true,
            value: window,
          })
      }}
    />
  )
}
async function setup(attached = true, enabled = true) {
  div.getClientRects = () => (visible ? [{}] : []) as unknown as DOMRectList
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    const { op } = JSON.parse(String(init.body))
    return Response.json(
      op === "review"
        ? { token: "opaque", provider: "Recipient", scope: "personal" }
        : { ok: true },
    )
  }) as unknown as typeof fetch
  await act(async () =>
    root.render(
      <DashboardHost
        identity="me"
        plugins={[{ ...plugin, enabled }]}
        fr={false}
        tourActive={false}
        navigate={async () => {
          calls++
          return outcome
        }}
      >
        <Probe attached={attached} />
      </DashboardHost>,
    ),
  )
}
const wait = () => new Promise((resolve) => setTimeout(resolve, 5))
const caller = { plugin, valid: () => true, owner: {} }
const button = (name: string) =>
  Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent === name,
  )!
async function click(name = "Allow") {
  await act(async () => {
    trustedClick(button(name))
    await wait()
  })
}
function send(id: string, frame = "exact") {
  const channel = new MessageChannel()
  const response = new Promise<any>((resolve) => {
    channel.port1.onmessage = (e) => {
      resolve(e.data)
      channel.port1.close()
    }
  })
  const source =
    div.querySelector<HTMLIFrameElement>('[title="example"]')!.contentWindow!
  window.dispatchEvent(
    new MessageEvent("message", {
      source,
      origin: "null",
      ports: [channel.port2],
      data: {
        source: "open-bot-frame",
        type: "dashboard-action",
        id,
        frame,
        request: { action: "open.chat" },
      },
    }),
  )
  return response
}
afterEach(async () => {
  await act(async () => {
    host?.clear()
    root.render(null)
    await wait()
  })
  globalThis.fetch = orig
  calls = starts = cancellations = stop = 0
  visible = true
  outcome = "completed"
})
afterAll(() => {
  act(() => root.unmount())
  div.remove()
  if (own) GlobalRegistrator.unregister()
})

test("a forged frame, replay, synthetic approval, second review and double click cannot navigate", async () => {
  await setup()
  expect((await send("x", "wrong")).error.code).toBe("invalid_request")
  let result!: Promise<any>
  await act(async () => {
    result = send("a")
    await wait()
  })
  expect((await send("a")).error.code).toBe("invalid_request")
  expect((await send("b")).error.code).toBe("busy")
  expect(
    document
      .querySelector('[role="dialog"]')
      ?.getAttribute("data-ob-ui-protected"),
  ).toBe("true")
  act(() => button("Allow").click())
  expect(calls).toBe(0)
  await act(async () => {
    const ok = button("Allow")
    trustedClick(ok)
    trustedClick(ok)
    await wait()
  })
  expect((await result).value).toEqual({ status: "completed" })
  expect(calls).toBe(1)
})

test("denial, dirty-form and stale document refuse without retry", async () => {
  await setup()
  let result!: Promise<any>
  await act(async () => {
    result = send("1")
    await wait()
  })
  await click("Cancel")
  expect((await result).error.code).toBe("denied")
  outcome = "dirty_form"
  await act(async () => {
    result = send("2")
    await wait()
  })
  await click()
  expect((await result).error.code).toBe("dirty_form")
  expect(calls).toBe(1)
  await act(async () => {
    void send("3")
    await wait()
  })
  await act(async () => {
    div
      .querySelector<HTMLIFrameElement>('[title="example"]')!
      .dispatchEvent(new Event("load"))
    await wait()
  })
  expect(host.jobs.size).toBe(0)
  expect(calls).toBe(1)
})

test("operations are owned by the initiating document and abort on hide, revocation or A-B-A", async () => {
  for (const reason of ["hide", "revoke", "switch"]) {
    await setup()
    let result!: ReturnType<DashboardCoordinator["request"]>
    await act(async () => {
      result = host.request(caller, { action: "chat.dictate" })
      await wait()
    })
    await click()
    const receipt = await result
    expect(Object.keys(receipt).sort()).toEqual(["handle", "status"])
    const request = {
      action: "chat.dictate",
      op: "stop",
      handle: receipt.handle,
    }
    await expect(
      host.request({ ...caller, owner: {} }, request),
    ).rejects.toThrow("stale_context")
    await host.request(caller, request)
    if (reason === "hide") {
      visible = false
      host.check()
      visible = true
    }
    if (reason === "revoke") await setup(true, false)
    if (reason === "switch") {
      await setup(false)
      await setup()
    }
    await expect(host.request(caller, request)).rejects.toThrow("stale_context")
    expect(host.jobs.size).toBe(0)
  }
  expect([starts, stop, cancellations]).toEqual([3, 3, 3])
})

test("unauthorized frames cannot probe the selected chat before acceptance", async () => {
  await setup()
  let reads = 0
  const hidden: DashboardChat = {
    ...chat,
    messages: () => {
      reads++
      return []
    },
  }
  host.chats.add(hidden)
  await expect(
    host.request(
      caller,
      { action: "chat.readMessage", target: "latestReply" },
      hidden,
    ),
  ).rejects.toThrow("unavailable")
  expect(reads).toBe(0)
  expect(host.jobs.size).toBe(0)
})

test("AccountSwitchReview pre-mints approval before dialog, blocks concurrent requestSwitch, rejects untrusted clicks, and releases unused token on cancel/abort", async () => {
  const accountPlugin = {
    id: "acc-inst",
    pluginId: "quota-switch",
    frameRevision: "r-acc",
    enabled: true,
    name: "Quota Switch",
    manifest: {
      permissions: { providerAccounts: ["read", "switch"] },
    },
  } as InstalledPluginInfo
  const aId = "11111111-1111-4111-8111-111111111111"
  const bId = "22222222-2222-4222-8222-222222222222"
  const callsLog: string[] = []
  let mintCount = 0
  let releaseCount = 0
  let activateToken = ""
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    callsLog.push(`${init?.method ?? "GET"} ${u}`)
    if (u.startsWith("/api/providers/accounts/approval")) {
      const body = JSON.parse(String(init?.body ?? "{}"))
      if (body.op === "release") {
        releaseCount++
        return Response.json({ ok: true })
      }
      mintCount++
      return Response.json({
        token: `tok-${mintCount}`,
        expiresAt: Date.now() + 60_000,
      })
    }
    if (u.endsWith("/activate")) {
      const headers = new Headers(init?.headers)
      activateToken = headers.get("x-ob-account-switch-approval") ?? ""
      return Response.json({
        status: "completed",
        account: { accountId: bId, label: "Backup" },
      })
    }
    return Response.json({
      accounts: [
        {
          accountId: aId,
          label: "Main",
          provider: "codex",
          scope: "personal",
          active: true,
          weeklyRemainingPct: 10,
          shortWindowRemainingPct: 20,
          resetAt: null,
          weeklyResetAt: null,
          shortWindowResetAt: null,
          status: "warning",
          fiveHour: null,
          weekly: null,
          observedAt: Date.now(),
          stale: false,
          lastErrorCode: null,
          createdAt: 1000,
          lastUsedAt: 1000,
        },
        {
          accountId: bId,
          label: "Backup",
          provider: "codex",
          scope: "personal",
          active: false,
          weeklyRemainingPct: 95,
          shortWindowRemainingPct: 100,
          resetAt: null,
          weeklyResetAt: null,
          shortWindowResetAt: null,
          status: "ok",
          fiveHour: null,
          weekly: null,
          observedAt: Date.now(),
          stale: false,
          lastErrorCode: null,
          createdAt: 1000,
          lastUsedAt: null,
        },
      ],
      pendingSwitches: {},
      thresholdPercent: 5,
      refreshedAt: Date.now(),
    })
  }) as unknown as typeof fetch

  await act(async () =>
    root.render(
      <DashboardHost
        identity="me"
        plugins={[accountPlugin]}
        fr={false}
        tourActive={false}
        navigate={async () => "completed"}
      >
        <Probe attached />
      </DashboardHost>,
    ),
  )

  const ac = new AbortController()
  const accCaller = {
    plugin: accountPlugin,
    valid: () => true,
    owner: {},
    signal: ac.signal,
  }

  // Concurrent requestSwitch calls in the same tick: second MUST get busy immediately.
  let firstPromise!: Promise<any>
  let secondResult!: any
  await act(async () => {
    firstPromise = host.requestAccounts(accCaller, {
      op: "switch",
      provider: "codex",
      accountId: bId,
    })
    secondResult = await host.requestAccounts(accCaller, {
      op: "switch",
      provider: "codex",
      accountId: bId,
    })
    await wait()
  })
  expect(secondResult).toEqual({
    status: "busy",
    provider: "codex",
    accountId: bId,
  })
  // Approval token MUST ALREADY be pre-minted BEFORE user clicks Confirm!
  expect(mintCount).toBe(1)
  expect(button("Switch account")).toBeTruthy()
  // Untrusted click MUST NOT activate
  await act(async () => {
    button("Switch account").click()
    await wait()
  })
  expect(activateToken).toBe("")
  // Trusted click activates using the pre-minted token (no second mint!)
  await click("Switch account")
  expect(await firstPromise).toEqual({
    status: "completed",
    provider: "codex",
    accountId: bId,
  })
  expect(mintCount).toBe(1)
  expect(activateToken).toBe("tok-1")

  // Cancel releases pre-minted token and triggers 5s cooldown
  let cancelPromise!: Promise<any>
  await act(async () => {
    cancelPromise = host.requestAccounts(accCaller, {
      op: "switch",
      provider: "codex",
      accountId: bId,
    })
    await wait()
  })
  expect(mintCount).toBe(2)
  await click("Cancel")
  expect(await cancelPromise).toEqual({
    status: "denied",
    provider: "codex",
    accountId: bId,
  })
  expect(releaseCount).toBe(1)
  // Immediate retry during 5s post-denial cooldown is denied without minting
  const duringCooldown = await host.requestAccounts(accCaller, {
    op: "switch",
    provider: "codex",
    accountId: bId,
  })
  expect(duringCooldown).toEqual({
    status: "denied",
    provider: "codex",
    accountId: bId,
  })
  expect(mintCount).toBe(2)
})
