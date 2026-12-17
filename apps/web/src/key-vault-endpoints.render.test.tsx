import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Endpoints } from "./Endpoints"
import { KeyVault } from "./KeyVault"
import { PluginsProvider } from "./plugin-ui"
import { resetTeamModeCache } from "./team"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})

function button(label: string) {
  const el = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === label,
  )
  if (!el) throw new Error(`Missing ${label}`)
  return el
}
async function click(label: string) {
  await act(async () => button(label).click())
}
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    const key = Object.keys(input).find((k) => k.startsWith("__reactProps$"))
    if (!key) throw new Error("Missing input props")
    input.value = value
    Reflect.get(input, key).onChange({ currentTarget: input, target: input })
  })
}
test("protected key shows scope, usage and recent dispatches and can be disabled", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const original = globalThis.fetch
  const writes: unknown[] = []
  const target = "api/weather/KEY"
  globalThis.fetch = (async (url, init) => {
    if (init?.method === "POST") writes.push(JSON.parse(String(init.body)))
    if (!String(url).endsWith("/api/secrets/vault"))
      return Response.json({ catalog: [], team: { mode: "personal" } })
    return Response.json({
      slots: [
        {
          target,
          label: "Weather",
          revision: "r1",
          linked: !writes.length,
          binding: {
            method: "GET",
            destination: "https://weather.example/api",
            expiresAt: 1,
            automation: writes.length
              ? undefined
              : {
                  parameters: ["city"],
                  fields: ["current.temp_c"],
                  maxUses: 5,
                  untilRevoked: true,
                },
          },
          uses: 2,
          history: [
            { at: Date.now(), endpoint: "GET https://weather.example/api" },
          ],
        },
      ],
    })
  }) as typeof fetch
  try {
    resetTeamModeCache()
    await act(async () => root.render(<KeyVault />))
    expect(host.textContent).toContain("Until revoked")
    expect(host.textContent).toContain("2 / 5 uses")
    expect(host.textContent).toContain("Parameters: city")
    expect(host.textContent).toContain("Returned fields: current.temp_c")
    expect(host.querySelector("details")?.textContent).toContain(
      "GET https://weather.example/api",
    )
    await click("Disable API access")
    expect(writes).toEqual([{ mode: "revoke", target, revision: "r1" }])
    expect(host.textContent).toContain("Manual approval")
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
    resetTeamModeCache()
    host.remove()
  }
})

test("protected GitHub key shows active git leases and revokes them", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const original = globalThis.fetch
  const revoked: string[] = []
  globalThis.fetch = (async (url, init) => {
    const u = String(url)
    if (init?.method === "POST" && u.includes("/api/secrets/git/leases/")) {
      revoked.push(u)
      return Response.json({ ok: true })
    }
    if (!u.endsWith("/api/secrets/vault"))
      return Response.json({ catalog: [], team: { mode: "personal" } })
    return Response.json({
      slots: [
        {
          target: "api/github/GITHUB_TOKEN",
          label: "GitHub token",
          revision: "r-gh",
          linked: true,
        },
      ],
      gitLeases: revoked.length
        ? []
        : [
            {
              id: "gt_lease_1",
              repo: "M2Tech-Solutions/maza-bar-a-pates",
              mode: "read",
              kind: "lease",
              createdAt: Date.now() - 5000,
              expiresAt: Date.now() + 3600_000,
              uses: 3,
            },
          ],
    })
  }) as typeof fetch
  try {
    resetTeamModeCache()
    await act(async () => root.render(<KeyVault />))
    expect(host.textContent).toContain("Active Git repository grants")
    expect(host.textContent).toContain("M2Tech-Solutions/maza-bar-a-pates")
    expect(host.textContent).toContain("git read")
    expect(host.textContent).toContain("3 uses")
    await click("Revoke")
    expect(revoked).toEqual(["/api/secrets/git/leases/gt_lease_1/revoke"])
    expect(host.textContent).not.toContain("M2Tech-Solutions/maza-bar-a-pates")
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
    resetTeamModeCache()
    host.remove()
  }
})

test("vault save only sends the selected draft and preserves the other after refresh", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const original = globalThis.fetch
  const writes: unknown[] = []
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/api/secrets/vault"))
      return Response.json({ slots: [] })
    if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)))
    return Response.json({
      team: { mode: "personal", lockModelPicker: false, lockWatchdog: false },
      catalog: ["one", "two"].map((id) => ({
        id,
        label: id,
        usedBy: [],
        fields: [{ id: "apiKey", secret: true, label: "Key" }],
      })),
    })
  }) as typeof fetch
  try {
    resetTeamModeCache()
    await act(async () => root.render(<KeyVault />))
    const fields = host.querySelectorAll<HTMLInputElement>(
      'input[type="password"]',
    )
    await type(fields[0], "first")
    await type(fields[1], "second")
    await click("Save")
    expect(writes).toEqual([{ slug: "one", apiKey: "first" }])
    expect(fields[0].value).toBe("")
    expect(fields[1].value).toBe("second")
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
    resetTeamModeCache()
    host.remove()
  }
})
function passwordInput(container: ParentNode, label: string) {
  const inputs = Array.from(
    container.querySelectorAll<HTMLInputElement>('input[type="password"]'),
  )
  const el = inputs.find((input) => {
    // mui-lite renders <label> as a sibling of the input's wrapper div, so
    // walk up to the field container before matching the label text.
    let node: HTMLElement | null = input
    for (
      let depth = 0;
      node && depth < 4;
      depth += 1, node = node.parentElement
    )
      if (node.textContent?.includes(label)) return true
    return false
  })
  if (!el) throw new Error(`Missing ${label}`)
  return el
}

function enabledButton(label: string) {
  const el = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === label && !b.disabled,
  )
  if (!el) throw new Error(`Missing enabled ${label}`)
  return el
}

test("the Keys tab carries the marketplace account keys and saves through the marketplace routes", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const original = globalThis.fetch
  const writes: { url: string; body: unknown }[] = []
  const deletes: string[] = []
  globalThis.fetch = (async (url, init) => {
    const path = String(url)
    if (path.endsWith("/api/secrets/vault")) return Response.json({ slots: [] })
    if (path.endsWith("/api/keys"))
      return Response.json({
        catalog: [
          {
            id: "cloudflare",
            label: "Cloudflare",
            usedBy: [],
            fields: [{ id: "apiKey", secret: true, label: "API token" }],
          },
        ],
        entries: [],
        sources: {},
      })
    if (path.endsWith("/api/plugins/marketplace/key")) {
      if (init?.method === "PUT") {
        writes.push({ url: path, body: JSON.parse(String(init.body)) })
        return Response.json({ ok: true })
      }
      if (init?.method === "DELETE") {
        deletes.push("instance")
        return Response.json({ ok: true })
      }
      return Response.json({
        configured: true,
        hint: "AB12",
        source: "account",
      })
    }
    if (path.endsWith("/api/plugins/marketplace/user-key")) {
      if (init?.method === "PUT") {
        writes.push({ url: path, body: JSON.parse(String(init.body)) })
        return Response.json({ ok: true })
      }
      if (init?.method === "DELETE") {
        deletes.push("user")
        return Response.json({ ok: true })
      }
      return Response.json({ set: true, hint: "CD34" })
    }
    return Response.json({})
  }) as typeof fetch
  try {
    await act(async () => root.render(<KeyVault isAdmin />))
    expect(document.body.innerText).toContain("Marketplace account")
    expect(document.body.innerText).toContain(
      "Instance fallback key (obm_…, not your personal key)",
    )
    const user = passwordInput(host, "Your marketplace key")
    await type(user, "obm_userkey123456789012345678")
    await act(async () => enabledButton("Save").click())
    expect(writes.length).toBe(1)
    expect(writes[0].url.endsWith("/api/plugins/marketplace/user-key")).toBe(
      true,
    )
    expect(writes[0].body).toEqual({
      key: "obm_userkey123456789012345678",
    })
    await act(async () => enabledButton("Remove").click())
    expect(deletes).toEqual(["user"])
    const instance = passwordInput(host, "Instance fallback key")
    await type(instance, "obm_instkey123456789012345678")
    await act(async () => enabledButton("Save").click())
    expect(writes.length).toBe(2)
    expect(writes[1].url.endsWith("/api/plugins/marketplace/key")).toBe(true)
    expect(writes[1].body).toEqual({
      key: "obm_instkey123456789012345678",
    })
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
    host.remove()
  }
})

test("a non-admin sees no instance marketplace row on the Keys tab", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const original = globalThis.fetch
  globalThis.fetch = (async (url) => {
    const path = String(url)
    if (path.endsWith("/api/secrets/vault")) return Response.json({ slots: [] })
    if (path.endsWith("/api/keys"))
      return Response.json({ catalog: [], entries: [], sources: {} })
    if (path.endsWith("/api/plugins/marketplace/key"))
      return Response.json({
        configured: false,
        hint: null,
        source: "instance",
      })
    if (path.endsWith("/api/plugins/marketplace/user-key"))
      return Response.json({ set: false, hint: null })
    return Response.json({})
  }) as typeof fetch
  try {
    await act(async () => root.render(<KeyVault />))
    expect(document.body.innerText).toContain("Marketplace account")
    expect(document.body.innerText).toContain("Your marketplace key")
    expect(document.body.innerText).not.toContain("Instance fallback key")
  } finally {
    globalThis.fetch = original
    await act(async () => root.unmount())
    host.remove()
  }
})

test("blank replacement, cancelled removal and cancelled test never issue requests", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const original = globalThis.fetch
  const confirm = window.confirm
  const socket = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket
  const warnings: string[] = []
  const calls: string[] = []
  let allow = false
  window.confirm = (message) => {
    warnings.push(String(message))
    return allow
  }
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/installed"))
      return Response.json({
        plugins: [
          {
            name: "Demo",
            pluginId: "demo",
            enabled: true,
            manifest: { dashboard: { pages: { public: true } } },
          },
        ],
      })
    if (String(url).endsWith("/pages"))
      return Response.json({ pages: [], desktop: "running" })
    if (init?.method === "POST") calls.push(String(init.body))
    if (String(url).endsWith("/hooks/demo")) calls.push("test")
    return Response.json({ enabled: true, secured: true, path: "/hooks/demo" })
  }) as typeof fetch
  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="demo">
          <Endpoints />
        </PluginsProvider>,
      ),
    )
    expect(button("Replace").disabled).toBe(true)
    await type(host.querySelectorAll("input")[1], "   ")
    expect(button("Replace").disabled).toBe(true)
    await click("Remove")
    await click("Test")
    expect(warnings[0]).toContain("Anyone")
    expect(warnings[1]).toContain("trigger plugin actions")
    expect(calls).toEqual([])
    allow = true
    await click("Test")
    await click("Remove")
    expect(calls).toEqual(["test", JSON.stringify({ secret: "" })])
  } finally {
    window.confirm = confirm
    globalThis.WebSocket = socket
    globalThis.fetch = original
    await act(async () => root.unmount())
    host.remove()
  }
})
