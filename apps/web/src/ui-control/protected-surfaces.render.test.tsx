import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import type { Root } from "react-dom/client"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) {
  GlobalRegistrator.register({ url: "https://bot.example/config/voice" })
}
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const { createRoot } = await import("react-dom/client")
const { hasOpenProtectedModal, isProtectedElement, probeDocument } = await import(
  "@open-bot/nav-dom"
)
const { VaultShortcut } = await import("../KeyVault")
const { SecretCard } = await import("../SecretDock")
const { TwoFactor } = await import("../TwoFactor")
const { SetCredentials } = await import("../Login")
const { trustedClick } = await import("../test-trusted")

let root: Root | null = null
let container: HTMLDivElement
const realFetch = globalThis.fetch

afterAll(() => {
  globalThis.fetch = realFetch
  if (root) {
    act(() => root?.unmount())
    root = null
  }
  if (registeredHere) GlobalRegistrator.unregister()
})

beforeEach(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "https://bot.example/config/voice" })
  }
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes("/api/secrets/vault")) {
      return Response.json({ slots: [] })
    }
    if (url.includes("/api/keys")) {
      return Response.json({ catalog: [], sources: {}, shared: false })
    }
    return Response.json({})
  }) as unknown as typeof fetch
  if (root) {
    act(() => root?.unmount())
    root = null
  }
  document.body.innerHTML = ""
  container = document.createElement("div")
  document.body.appendChild(container)
})

describe("Protected dashboard surfaces regression suite", () => {
  test("VaultShortcut button and opened KeyVault modal are tagged data-ob-ui-protected", async () => {
    root = createRoot(container)
    await act(async () => {
      root!.render(<VaultShortcut language="en" isAdmin />)
    })
    const btn = container.querySelector("button")!
    expect(isProtectedElement(btn)).toBe(true)

    // Probe must omit the protected VaultShortcut trigger
    const before = probeDocument(document, { scopeRoot: container, scopeKey: "primary" })
    expect(before.elements).toHaveLength(0)

    await act(async () => {
      trustedClick(btn)
      await Promise.resolve()
    })
    expect(hasOpenProtectedModal(document)).toBe(true)
  })

  test("SecretCard is protected and ignores synthetic form submit", async () => {
    let submitted = 0
    globalThis.fetch = (async () => {
      submitted += 1
      return Response.json({})
    }) as unknown as typeof fetch

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <SecretCard
          card={{
            id: "c1",
            sessionId: "ses_1",
            status: "waiting",
            method: "POST",
            host: "example.org",
            path: "/hook",
            expiresAt: Date.now() + 60_000,
            plugin: { id: "p1", name: "Weather", key: "k1", label: "Key" },
          } as never}
          refresh={() => {}}
          dismiss={() => {}}
        />,
      )
    })
    const section = container.querySelector("section")!
    expect(isProtectedElement(section)).toBe(true)
    expect(probeDocument(document, { scopeRoot: container }).elements).toHaveLength(0)

    // Synthetic submit must NOT call fetch!
    const form = container.querySelector("form")
    if (form) {
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
        await Promise.resolve()
      })
    }
    expect(submitted).toBe(0)
  })

  test("TwoFactor and SetCredentials carry data-ob-ui-protected", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        totpEnabled: false,
        passkeys: [],
        recoveryRemaining: 0,
      })) as unknown as typeof fetch

    root = createRoot(container)
    await act(async () => {
      root!.render(<TwoFactor />)
      await new Promise((r) => setTimeout(r, 15))
    })
    expect(container.querySelector('[data-ob-ui-protected="true"]')).not.toBeNull()
    expect(probeDocument(document, { scopeRoot: container }).elements).toHaveLength(0)

    await act(async () => {
      root!.render(
        <SetCredentials
          me={{ id: "u1", email: "a@b.c", role: "user", language: "en", mustChangePassword: true } as never}
          onSaved={() => {}}
        />,
      )
    })
    expect(container.querySelector('form[data-ob-ui-protected="true"]')).not.toBeNull()
    expect(probeDocument(document, { scopeRoot: container }).elements).toHaveLength(0)
  })
})
