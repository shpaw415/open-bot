import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { AdminUser } from "./types"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})
const { createRoot } = await import("react-dom/client")
const { flushSync } = await import("react-dom")
const { PeopleTab } = await import("./PeopleTab")

test("filtering keeps mutations separate from Usage selection and invalidates stale confirmations", () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const users: AdminUser[] = Array.from({ length: 11 }, (_, i) => ({
    id: `id${i}`,
    email: `u${i}@example.org`,
    role: i ? "user" : "admin",
    disabled: false,
    mustChangePassword: false,
    desktop: "running",
    createdAt: 1,
    lastActiveAt: null,
  }))
  const calls: string[] = []
  const render = (rows: AdminUser[]) =>
    flushSync(() =>
      root.render(
        <PeopleTab
          users={rows}
          meId="id0"
          selectedId="id0"
          daily={[]}
          days={7}
          loading={false}
          busy={false}
          invites={[{ code: "A+B", email: null, createdAt: 1, usedAt: null }]}
          onSelect={(id) => calls.push(id)}
          onAct={async (path, init) => {
            calls.push(`${init?.method} ${path}`)
          }}
          onCreateInvite={async () => {}}
          onCopyInvite={() => {}}
          onResetDesktop={async () => {}}
        />,
      ),
    )
  const button = (name: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name,
    )
  function click(name: string) {
    const node = button(name)
    if (!node) throw Error(name)
    flushSync(() => node.click())
  }
  try {
    render(users)
    click("Next")
    expect(button("Actions for u0@example.org")).toBeUndefined()
    const role = host.querySelector("select")
    if (!role) throw Error("Missing role filter")
    flushSync(() => {
      role.value = "admin"
      role.dispatchEvent(new Event("change", { bubbles: true }))
    })
    click("Actions for u0@example.org")
    expect(button("Delete account")?.disabled).toBe(true)
    expect(button("Remove admin access")?.disabled).toBe(true)
    click("Cancel")
    click("Clear filters")
    click("Actions for u1@example.org")
    click("Delete account")
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "u1@example.org",
    )
    render(users.filter((row) => row.id !== "id1"))
    expect(button("Delete account")).toBeUndefined()
    click("Cancel")
    click("Actions for u2@example.org")
    click("Disable account")
    expect(calls).toEqual([])
    click("Disable account")
    click("Revoke invite A+B")
    expect(calls).toEqual(["POST /api/admin/users/id2/disable"])
    click("Revoke invite")
    expect(calls.at(-1)).toBe("DELETE /api/admin/invites/A%2BB")
  } finally {
    root.unmount()
    host.remove()
  }
})
