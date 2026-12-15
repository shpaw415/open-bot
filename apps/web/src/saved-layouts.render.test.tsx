import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { readLayouts } from "./saved-layouts"

const ownDom = !GlobalRegistrator.isRegistered
if (ownDom) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(async () => {
  if (ownDom) await GlobalRegistrator.unregister()
})

test("save, reopen, restore from an unsupported split and confirm deletion", async () => {
  const { createRoot } = await import("react-dom/client")
  const { SavedLayoutsDialog } = await import("./saved-layouts-dialog")
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const confirm = window.confirm
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = env.IS_REACT_ACT_ENVIRONMENT
  env.IS_REACT_ACT_ENVIRONMENT = true
  const account = crypto.randomUUID()
  const url = "/chat?split=%2Fnotes%3Aapp"
  const restored: string[] = []
  const render = (value: string) => act(async () => {
    root.render(<SavedLayoutsDialog key={value} account={account} fr={false}
      catalog={{ apps: new Set(["notes:app"]), actions: [] }} url={value}
      state={{ ratio: 0.4, focus: 2, reversed: true }} onClose={() => {}}
      onRestore={(_, target) => restored.push(target)} />)
  })
  const click = (selector: string) => act(async () => {
    document.querySelector<HTMLButtonElement>(selector)!.click()
  })
  try {
    await render(url)
    const input = document.querySelector<HTMLInputElement>('[aria-label="Layout name"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Desk")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await click('form button[type="submit"]')
    expect(readLayouts(account)?.[0]?.name).toBe("Desk")
    await render("/config?split=%2Fchat")
    await click('[aria-label="Restore Desk"]')
    expect(restored).toEqual([url])
    window.confirm = () => false
    await click('[aria-label="Delete Desk"]')
    expect(readLayouts(account)).toHaveLength(1)
    window.confirm = () => true
    await click('[aria-label="Delete Desk"]')
    expect(readLayouts(account)).toEqual([])
  } finally {
    window.confirm = confirm
    await act(async () => root.unmount())
    env.IS_REACT_ACT_ENVIRONMENT = previous
    host.remove()
    localStorage.removeItem(`ob-saved-layouts:v1:${account}`)
  }
})
