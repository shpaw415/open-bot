import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { UsageTab } from "./admin/UsageTab"
import { Improvements } from "./Improvements"

const own = !GlobalRegistrator.isRegistered
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})

test("usage exposes exact counts without a canvas, separate from fleet totals", () => {
  const user = {
    id: "a",
    email: "a@example.test",
    role: "user",
    desktop: "running",
    createdAt: 1,
    disabled: false,
    mustChangePassword: false,
    lastActiveAt: null,
  } as const
  const daily = [
    {
      day: "2026-10-01",
      users: [
        {
          userId: user.id,
          email: user.email,
          byKind: {
            chat: {
              promptTokens: 1000,
              completionTokens: 234,
              totalTokens: 1234,
              calls: 3,
            },
          },
        },
      ],
    },
  ]
  const html = renderToStaticMarkup(
    <UsageTab
      users={[user]}
      daily={daily}
      loading={false}
      usage={{ daily, days: 7, totals: { totalTokens: 5000, calls: 12 } }}
      selectedId="a"
      onSelect={() => {}}
    />,
  )
  expect(html).toContain(
    "1,234 tokens (1,000 prompt, 234 completion) · 3 calls",
  )
  expect(html).toContain("5,000 tokens · 12 calls across all users")
})

test("failed report reads recover and hit ordering applies before pagination", async () => {
  const host = document.createElement("div")
  const root = createRoot(host)
  const original = globalThis.fetch
  let attempt = 0
  globalThis.fetch = (async () =>
    ++attempt === 1
      ? Response.json({ error: "offline" }, { status: 400 })
      : Response.json({
          improvements: Array.from({ length: 11 }, (_, i) => ({
            id: String(i),
            title: `Fixture ${i}`,
            hits: i + 1,
            status: "open",
            kind: "bug",
            surface: "test",
            lastSeenAt: 1,
          })),
        })) as unknown as typeof fetch
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent === label,
    )
    if (!button) throw new Error(`Missing ${label}`)
    await act(async () => button.click())
  }
  try {
    await act(async () => root.render(<Improvements />))
    expect(host.textContent).toContain("Could not load reports")
    await click("Retry")
    expect(host.textContent).not.toContain("Fixture 10")
    await click("Most hits first")
    expect(host.querySelector("tbody button")?.textContent).toBe("Fixture 10")
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
  }
})
