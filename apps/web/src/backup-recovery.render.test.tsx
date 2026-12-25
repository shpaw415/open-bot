import { afterAll, afterEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import type { Me } from "./api"
import { Backup } from "./Backup"
import { dirtyForms } from "./dirty-form"
import { ResetApprovals } from "./ResetApprovals"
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

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.dispatchEvent(new Event("change", { bubbles: true }))
}

test("backup restore supports plugin-DB-only users, shared Viking, and requires RESTORE + password for control DB", async () => {
  const users = [
    {
      userId: "u",
      email: "u@example.org",
      volumes: [],
      pluginDbs: [
        { pluginId: "notes", file: "plugin-notes.sqlite.gz", bytes: 40 },
      ],
    },
  ]
  const manifest = {
    id: "20261218T000000Z-ab12",
    users,
    startedAt: 1,
    finishedAt: 2,
    trigger: "manual",
    label: null,
    totalBytes: 50,
    hasControlDb: true,
    hasSharedViking: true,
    warnings: ["ob-home-u: file changed as we read it"],
    controlDb: { bytes: 10 },
    sharedViking: {
      volume: "ob-viking-team",
      file: "shared-viking.tar.gz",
      bytes: 20,
    },
  }
  let restore: unknown
  let putConfig: unknown
  let remoteListing: unknown = {
    backups: [{ ...manifest, presentLocally: false }],
    unavailable: 1,
  }
  globalThis.fetch = (async (input, init) => {
    const url = String(input)
    if (init?.method === "POST" && url.includes("/restore")) {
      restore = JSON.parse(String(init.body))
      return Response.json({ opIds: ["op-1"] })
    }
    if (init?.method === "PUT" && url.endsWith("/api/backup/config")) {
      putConfig = JSON.parse(String(init.body))
      return Response.json({ config: putConfig })
    }
    if (url.includes("/api/reset-ops/")) {
      return Response.json({ id: "op-1", state: "done", detail: "staged" })
    }
    if (url.endsWith("/api/backup/remote")) return Response.json(remoteListing)
    if (url.endsWith("/api/backup")) {
      return Response.json({
        backups: [manifest],
        status: { running: false, lastRunAt: null, lastError: null },
        config: {
          enabled: false,
          schedule: "0 4 * * *",
          keepLocal: 5,
          keepRemote: 20,
          encryptionPassphrase: "••••••••",
          encryptionEnabled: true,
          bucket: {
            endpoint: "https://r2.example.com",
            region: "auto",
            provider: "Other",
            accessKeyId: "ak",
            secretAccessKey: "••••••••",
            bucket: "bk",
            prefix: "",
          },
        },
      })
    }
    return Response.json({ manifest })
  }) as typeof fetch

  root = createRoot(host)
  await act(async () =>
    root.render(
      <Backup me={{ id: "u", role: "admin", email: "u@example.org" } as Me} />,
    ),
  )

  // Copy accurately reflects synced plugin DB inclusion & renders backup warnings
  expect(host.textContent).toContain("private synced plugin databases")
  expect(host.textContent).not.toContain("exclude synced plugin databases")
  expect(host.textContent).toContain("1 warning(s)")
  expect(host.textContent).toContain("file changed as we read it")

  // Healthy snapshots remain recoverable even when another upload is incomplete.
  const listRemote = () =>
    act(async () => button("List bucket backups").click())
  await listRemote()
  expect(host.textContent).toContain("Couldn’t read 1 backup manifest.")
  expect(button("Pull to local").disabled).toBe(false)
  remoteListing = { backups: [], unavailable: 2 }
  await listRemote()
  expect(host.textContent).toContain("Couldn’t read 2 backup manifests.")
  expect(host.textContent).not.toContain("No remote backups found")
  remoteListing = { backups: [] }
  await listRemote()
  expect(host.textContent).toContain("No remote backups found")
  expect(host.textContent).not.toContain("Couldn’t read")

  // Editable password inputs must NOT contain literal SECRET_MASK bullets (prevents silent corruption)
  const passwordInputs = Array.from(
    host.querySelectorAll<HTMLInputElement>("input[type=password]"),
  )
  for (const input of passwordInputs) {
    expect(input.value).toBe("")
  }

  // Saving without editing passphrase preserves SECRET_MASK; removing bucket sends bucket: null
  await act(async () => button("Remove bucket").click())
  await act(async () => button("Save").click())
  expect(
    (putConfig as { bucket: unknown; encryptionPassphrase: string }).bucket,
  ).toBeNull()
  expect(
    (putConfig as { encryptionPassphrase: string }).encryptionPassphrase,
  ).toBe("••••••••")

  // Open Restore dialog
  await act(async () => button("Restore").click())
  expect(button("Restore desktop").disabled).toBe(true)

  const radios =
    document.querySelectorAll<HTMLInputElement>("input[type=radio]")
  // Radio 0: plugin-DB-only user (0 volumes, 1 plugin DB) IS selectable!
  expect(radios[0]?.disabled).toBe(false)
  await act(async () => radios[0]?.click())
  expect(button("Restore desktop").disabled).toBe(false)

  // Radio 1: Shared OpenViking; Radio 2: Control database
  await act(async () => radios[2]?.click())
  // Control DB restore button stays disabled until RESTORE + password are entered
  expect(button("Restore database and restart").disabled).toBe(true)
  const dialogInputs = Array.from(
    document.querySelectorAll<HTMLInputElement>(
      "[role=dialog] input:not([type=radio]):not([type=checkbox])",
    ),
  )
  await act(async () => {
    setInputValue(dialogInputs[0]!, "RESTORE")
    setInputValue(dialogInputs[1]!, "admin-pw")
  })
  expect(button("Restore database and restart").disabled).toBe(false)
  await act(async () => button("Restore database and restart").click())
  expect(restore).toEqual({
    backup: false,
    controlDb: true,
    userIds: [],
    confirm: "RESTORE",
    password: "admin-pw",
  })

  // Delete uses AccessibleDialog instead of window.confirm
  await act(async () => button("Delete").click())
  expect(document.body.textContent).toContain(
    "Delete backup 20261218T000000Z-ab12?",
  )
  await act(async () => button("Cancel").click())

  // Reset desktop dialog requires acknowledgment
  await act(async () => button("Reset my desktop").click())
  expect(button("Reset desktop").disabled).toBe(true)
})

test("ResetApprovals recovers pending agent approval via GET /api/reset-requests on mount", async () => {
  const OriginalWebSocket = globalThis.WebSocket
  class FakeWebSocket {
    close() {}
    addEventListener() {}
    removeEventListener() {}
  }
  Object.assign(globalThis, { WebSocket: FakeWebSocket })
  try {
    globalThis.fetch = (async (input) => {
      if (String(input).endsWith("/api/reset-requests")) {
        return Response.json({
          requests: [
            {
              id: "req-99",
              kind: "restore",
              backupId: "20261218T000000Z-ab12",
              label: "restore backup 20261218T000000Z-ab12",
              status: "pending",
              createdAt: Date.now(),
              expiresAt: Date.now() + 60_000,
              attempts: 0,
              result: null,
            },
          ],
        })
      }
      return Response.json({})
    }) as typeof fetch

    root = createRoot(host)
    await act(async () => {
      root.render(<ResetApprovals />)
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(document.body.textContent).toContain("Confirm desktop restore")
    expect(document.body.textContent).toContain("20261218T000000Z-ab12")
  } finally {
    Object.assign(globalThis, { WebSocket: OriginalWebSocket })
  }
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
