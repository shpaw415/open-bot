import { afterAll, afterEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import type { Me } from "./api"
import { Backup } from "./Backup"
import { dirtyForms } from "./dirty-form"
import { RecoveryCodes } from "./TwoFactor"

const ownsDom = !GlobalRegistrator.isRegistered
if (ownsDom) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")
const originalFetch = globalThis.fetch
const host = document.createElement("div")
document.body.append(host)
let root: ReturnType<typeof createRoot>
afterEach(async () => {
  globalThis.fetch = originalFetch
  await act(async () => root.unmount())
})
afterAll(async () => {
  host.remove()
  if (ownsDom) await GlobalRegistrator.unregister()
})

function button(label: string) {
  const found = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === label,
  )
  if (!found) throw new Error(`Missing ${label}`)
  return found
}

test("recent backup restores only the selected control database; reset requires acknowledgment", async () => {
  const users = [
    { userId: "u", email: "u@example.org", volumes: [{ file: "home.tar.gz" }] },
  ]
  const manifest = {
    id: "sample",
    users,
    startedAt: 1,
    totalBytes: 50,
    controlDb: { bytes: 1 },
  }
  let restore: unknown
  globalThis.fetch = (async (input, init) => {
    if (init?.method === "POST") restore = JSON.parse(String(init.body))
    return Response.json(
      String(input).endsWith("/api/backup")
        ? { backups: [manifest], status: { running: false } }
        : { run: { manifest } },
    )
  }) as typeof fetch
  root = createRoot(host)
  await act(async () =>
    root.render(
      <Backup me={{ id: "u", role: "admin", email: "u@example.org" } as Me} />,
    ),
  )
  expect(host.textContent).toContain("exclude synced plugin databases")
  await act(async () => button("Restore").click())
  expect(button("Restore desktop").disabled).toBe(true)
  const radios =
    document.querySelectorAll<HTMLInputElement>("input[type=radio]")
  await act(async () => radios[0]?.click())
  expect(button("Restore desktop").disabled).toBe(false)
  await act(async () => radios[1]?.click())
  expect(document.body.textContent).toContain("No automatic database backup")
  await act(async () => button("Restore database and restart").click())
  expect(restore).toEqual({ backup: false, controlDb: true, userIds: [] })
  await act(async () => button("Reset my desktop").click())
  expect(document.body.textContent).toContain(
    "permanently deletes your synced plugin databases",
  )
  expect(button("Reset desktop").disabled).toBe(true)
})

test("recovery codes guard navigation and cannot be dismissed without acknowledgment", async () => {
  root = createRoot(host)
  await act(async () =>
    root.render(
      <RecoveryCodes
        codes={["sample-code"]}
        onDone={() => root.render(null)}
      />,
    ),
  )
  expect(host.textContent).toContain("sample-code")
  expect(dirtyForms.hasDirty()).toBe(true)
  expect(button("Masquer et terminer").disabled).toBe(true)
  await act(async () =>
    host.querySelector<HTMLInputElement>("input[type=checkbox]")?.click(),
  )
  await act(async () => button("Masquer et terminer").click())
  expect(host.textContent).not.toContain("sample-code")
  expect(dirtyForms.hasDirty()).toBe(false)
})
