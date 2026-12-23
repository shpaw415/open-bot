import { describe, expect, test } from "bun:test"
import { openDatabase, type InstalledPlugin, type User } from "@open-bot/db"
import type { PluginManifest, PluginStackManifest } from "@open-bot/plugin-kit"
import { HttpError } from "./http-error"
import { type MarketDetail, validateDashboardLayout } from "./plugins"
import { handlePluginStacks } from "./plugin-stacks"
import { ensureLayoutFolder, installedStackTours, readInstalledStacks, stackDriftStatus, type StackDeps } from "./plugin-stack-install"
import { handleTours } from "./tours"

function makeMarketDetail(
  id: string,
  version: string,
  overrides: Partial<{
    securityStatus: string
    priceCents: number | null
    status: "approved" | "pending" | "rejected"
    manifest: Partial<PluginManifest>
  }> = {},
): MarketDetail {
  const manifest: PluginManifest = {
    id,
    name: `Plugin ${id}`,
    version,
    description: `Description for ${id}`,
    author: "alice",
    repo: `alice/${id}`,
    category: "productivity",
    tags: [],
    configs: [
      { key: "theme", label: "Theme", def: "light", type: "enum", options: ["light", "dark"] },
      { key: "api_key", label: "API Key", def: "", type: "secret" },
    ],
    dashboard: {
      tabs: [{ id: "main", title: "Main", kind: "app" }],
      ...(id === "alpha"
        ? {
            tourTargets: [
              {
                page: "app:main",
                target: "alpha.create",
                purpose: "Create item",
                behavior: "Creates an item in alpha",
                action: "click",
                risk: "write",
              },
            ],
          }
        : {}),
    },
    ...(overrides.manifest ?? {}),
  }
  const sec = overrides.securityStatus ?? "pass"
  return {
    plugin: {
      id,
      name: manifest.name,
      version,
      description: manifest.description,
      author: manifest.author,
      repo: manifest.repo,
      category: manifest.category,
      tags: [],
      status: overrides.status ?? "approved",
      downloads: 10,
      priceCents: overrides.priceCents ?? null,
      createdAt: 100,
      updatedAt: 100,
    },
    manifest,
    readme: null,
    security: {
      status: sec,
      notes: [],
      analyzedAt: 100,
    },
    versions: [
      {
        version,
        createdAt: 100,
        notes: null,
        securityStatus: sec,
        artifactSha256: "a".repeat(64),
      },
    ],
  }
}

const sampleStack: PluginStackManifest = {
  schemaVersion: 1,
  id: "research-flow",
  name: "Research Flow",
  version: "1.0.0",
  description: "End-to-end research workflow.",
  author: "alice",
  category: "productivity",
  tags: ["research"],
  icon: "🧭",
  layoutFolder: "Research",
  workflowGuide: "## Workflow\nUse Alpha then Beta.",
  plugins: [
    {
      pluginId: "alpha",
      version: "1.0.0",
      role: "Primary capture app",
      defaultSettings: { theme: "dark" },
    },
    {
      pluginId: "beta",
      optional: true,
      role: "Optional notes app",
    },
  ],
  tours: [
    {
      id: "guide",
      version: 1,
      title: { en: "Research workflow", fr: "Flux recherche" },
      trigger: "install",
      steps: [
        {
          id: "step-alpha",
          page: "/alpha:main",
          target: "alpha.create",
          title: "Capture",
          description: "Create an entry in Alpha.",
        },
        {
          id: "step-beta",
          page: "/beta:main",
          title: "Review",
          description: "Whole-page tour stop on Beta.",
        },
      ],
    },
  ],
}

function makeFixture(catalog: Record<string, MarketDetail>, failPlugin?: string) {
  const db = openDatabase(":memory:")
  const user: User = {
    id: "u-alice",
    role: "admin",
    email: "alice@example.org",
    createdAt: 1,
    disabled: false,
    passwordHash: "",
    mustChangePassword: false,
  }
  db.createUser(user)
  const emitted: unknown[] = []
  const hub = {
    emit(_userId: string, ev: { type: string; properties?: unknown }) {
      emitted.push(ev)
    },
  }
  const uninstalled: string[] = []
  const enabledPlugins: string[] = []
  const marketCalls: { path: string; init?: RequestInit & { json?: unknown } }[] = []
  const deps: StackDeps = {
    fetchPluginDetail: async (_db, pluginId) => {
      const detail = catalog[pluginId]
      if (!detail) throw new Error(`missing ${pluginId}`)
      return detail
    },
    marketplaceCall: async (_db, path, init) => {
      marketCalls.push({ path, init })
      if (path.startsWith("/api/stacks") && init?.method === "POST") {
        if (!init.json) {
          throw new HttpError(400, "invalid json", "invalid_json")
        }
        return Response.json({ stack: { id: "research-flow", version: "1.0.0" } }, { status: 201 })
      }
      if (path.startsWith("/api/stacks")) {
        throw new HttpError(503, "migration missing", "migration_missing")
      }
      return Response.json({ ok: true })
    },
    checkLicense: async (_db, pluginId) => ({
      paid: (catalog[pluginId]?.plugin.priceCents ?? 0) > 0,
      licensed: false,
      priceCents: catalog[pluginId]?.plugin.priceCents ?? null,
    }),
    enableOnePlugin: async (d, u, row) => {
      enabledPlugins.push(row.pluginId)
      d.setInstalledPluginEnabled(u.id, row.pluginId, true)
    },
    installOnePlugin: async ({ db: d, user: u, detail, settings }) => {
      if (detail.plugin.id === failPlugin) {
        return { ok: false, error: "simulated install error" }
      }
      d.createInstalledPlugin({
        id: crypto.randomUUID(),
        userId: u.id,
        pluginId: detail.plugin.id,
        version: detail.manifest.version,
        enabled: true,
        readme: null,
        source: "marketplace",
        localPath: null,
        manifest: JSON.stringify(detail.manifest),
        applied: JSON.stringify({
          tours: [
            {
              id: `plugin.${detail.plugin.id}.welcome`,
              version: 1,
              title: "Plugin welcome",
              group: "plugins",
              plugin: detail.plugin.id,
              trigger: "install",
              steps: [
                {
                  id: "s1",
                  page: "/apps",
                  title: "Apps",
                  description: "Welcome",
                },
              ],
            },
          ],
        }),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      if (settings) {
        for (const [k, v] of Object.entries(settings)) {
          d.setPluginSetting(u.id, detail.plugin.id, k, v)
        }
      }
      return { ok: true, plugin: d.installedPlugin(u.id, detail.plugin.id)! }
    },
    uninstallOnePlugin: async (d, u, row) => {
      uninstalled.push(row.pluginId)
      d.deleteInstalledPlugin(u.id, row.pluginId)
    },
  }

  const call = (
    method: string,
    path: string,
    body?: unknown,
    agent = false,
    headers: Record<string, string> = {},
  ) => {
    const url = new URL(`http://localhost${path}`)
    const req = new Request(url, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return Promise.resolve(
      handlePluginStacks(req, url, db, user, hub, undefined, agent, deps),
    )
  }

  return { db, user, hub, emitted, uninstalled, enabledPlugins, marketCalls, deps, call }
}

describe("Control plane plugin stacks", () => {
  test("an installed Worker blocks a same-version stack member before other installs", async () => {
    const { db, user, call } = makeFixture({
      alpha: makeMarketDetail("alpha", "1.0.0"),
      beta: makeMarketDetail("beta", "2.0.0"),
    })
    db.createInstalledPlugin({
      id: crypto.randomUUID(), userId: user.id, pluginId: "beta", version: "2.0.0",
      enabled: true, readme: null, source: "local", localPath: null,
      manifest: JSON.stringify({ id: "beta", version: "2.0.0", worker: { entry: "worker.ts" } }),
      applied: JSON.stringify({}), createdAt: 1, updatedAt: 1,
    })
    await call("POST", "/api/plugin-stacks", sampleStack)
    const stackId = "research-flow"
    const response = await call("POST", "/api/plugin-stacks/preview", { stackId })
    const { preview } = await response!.json()
    expect(preview.members).toContainEqual(expect.objectContaining({
      pluginId: "beta", status: "blocked", error: "A Worker occupies this plugin ID",
    }))
    const install = await call("POST", "/api/plugin-stacks/install", {
      stackId, stackReviewDigest: preview.stackReviewDigest, confirm: true,
    })
    expect(install?.status).toBe(409)
    expect(db.installedPlugin(user.id, "alpha")).toBeFalsy()
  })

  test("create, preview, install, tour serving, trigger suppression, and reference-counted uninstall", async () => {
    const { db, user, uninstalled, call } = makeFixture({
      alpha: makeMarketDetail("alpha", "1.0.0"),
      beta: makeMarketDetail("beta", "2.0.0"),
    })

    // Pre-install beta to verify uninstall never removes pre-existing plugins
    db.createInstalledPlugin({
      id: crypto.randomUUID(),
      userId: user.id,
      pluginId: "beta",
      version: "2.0.0",
      enabled: true,
      readme: null,
      source: "marketplace",
      localPath: null,
      manifest: JSON.stringify(makeMarketDetail("beta", "2.0.0").manifest),
      applied: JSON.stringify({}),
      createdAt: 1,
      updatedAt: 1,
    })

    // Create stack
    const created = await call("POST", "/api/plugin-stacks", sampleStack)
    expect(created?.status).toBe(201)

    // Preview stack
    const previewRes = await call("POST", "/api/plugin-stacks/preview", {
      stackId: "research-flow",
    })
    expect(previewRes?.status).toBe(200)
    const { preview } = (await previewRes!.json()) as {
      preview: {
        stackReviewDigest: string
        members: { pluginId: string; status: string }[]
        requiresConfirmation: boolean
      }
    }
    expect(preview.requiresConfirmation).toBe(true)
    expect(preview.members.find((m) => m.pluginId === "alpha")?.status).toBe("install")
    expect(preview.members.find((m) => m.pluginId === "beta")?.status).toBe(
      "already_installed",
    )

    // Refuses install without confirm under manual policy
    const noConfirm = await call("POST", "/api/plugin-stacks/install", {
      stackId: "research-flow",
      stackReviewDigest: preview.stackReviewDigest,
      confirm: false,
    })
    expect(noConfirm?.status).toBe(409)

    // Refuses install with stale digest
    const badDigest = await call("POST", "/api/plugin-stacks/install", {
      stackId: "research-flow",
      stackReviewDigest: "0".repeat(64),
      confirm: true,
    })
    expect(badDigest?.status).toBe(409)

    // Confirmed install succeeds
    const inst = await call("POST", "/api/plugin-stacks/install", {
      stackId: "research-flow",
      operationId: "op-install-1",
      stackReviewDigest: preview.stackReviewDigest,
      confirm: true,
    })
    expect(inst?.status).toBe(200)
    const instBody = (await inst!.json()) as {
      operation: { state: string; steps: { pluginId: string; state: string }[] }
    }
    expect(instBody.operation.state).toBe("completed")
    expect(
      db.pluginSettings(user.id, "alpha").find((s) => s.key === "theme")?.value,
    ).toBe("dark")
    expect(db.dashboardLayout(user.id)).toContain("Research")
    expect(validateDashboardLayout(db.dashboardLayout(user.id))).toBeNull()

    // Member plugin's install trigger was marked seen so workflow tour wins
    const tourState = JSON.parse(db.getSetting(`tour:${user.id}`) ?? "{}") as {
      seen?: string[]
    }
    expect(tourState.seen).toContain("plugin.alpha.welcome@1")

    // Stack workflow tour appears in GET /api/tours
    const toursUrl = new URL("http://localhost/api/tours")
    const toursRes = await handleTours(new Request(toursUrl), toursUrl, db, user)
    const toursJson = (await toursRes.json()) as {
      tours: { id: string; group: string; stack?: string; missingPlugins?: string[] }[]
    }
    const stackTour = toursJson.tours.find(
      (t) => t.id === "stack.research-flow.guide",
    )
    expect(stackTour?.group).toBe("stack")
    expect(stackTour?.stack).toBe("research-flow")
    expect(stackTour?.missingPlugins).toBeUndefined()

    // A Worker reusing a former member's ID cannot restore a stack or its tour.
    const previous = db.installedPlugin(user.id, "alpha")!.applied
    db.setInstalledPluginApplied(user.id, "alpha", {
      ...previous, worker: { digest: "d", revision: "r" },
    })
    const stack = readInstalledStacks(db, user.id)[0]!
    expect(stackDriftStatus(db, user.id, stack).missingPlugins).toEqual(["alpha"])
    const tours = installedStackTours(db, user.id, db.installedPlugins(user.id))
    expect(tours.find(t => t.id === stackTour?.id)?.missingPlugins).toEqual(["alpha"])
    db.setInstalledPluginApplied(user.id, "alpha", previous)

    // Disabling alpha annotates missingPlugins instead of hiding the tour
    db.setInstalledPluginEnabled(user.id, "alpha", false)
    const toursAfterDisable = (await (
      await handleTours(new Request(toursUrl), toursUrl, db, user)
    ).json()) as { tours: { id: string; missingPlugins?: string[] }[] }
    expect(
      toursAfterDisable.tours.find((t) => t.id === "stack.research-flow.guide")
        ?.missingPlugins,
    ).toEqual(["alpha"])

    // Receipt polling works
    const statusRes = await call(
      "GET",
      "/api/plugin-stacks/install-status/op-install-1",
    )
    expect(statusRes?.status).toBe(200)

    // Uninstall with removePlugins removes ONLY originated alpha, keeps pre-existing beta
    const uninst = await call("POST", "/api/plugin-stacks/research-flow/uninstall", {
      removePlugins: true,
    })
    expect(uninst?.status).toBe(200)
    const uninstJson = (await uninst!.json()) as {
      removedPlugins: string[]
      keptPlugins: { pluginId: string; reason: string }[]
    }
    expect(uninstJson.removedPlugins).toEqual(["alpha"])
    expect(uninstalled).toEqual(["alpha"])
    expect(uninstJson.keptPlugins.some((k) => k.pluginId === "beta")).toBe(true)

    // deleteUser cleans stack settings
    db.deleteUser(user.id)
    expect(db.getSetting(`plugin_stacks:${user.id}`)).toBeNull()
    expect(db.getSetting(`plugin_stack_installs:${user.id}`)).toBeNull()
    expect(db.getSetting(`plugin_stack_receipts:${user.id}`)).toBeNull()
  })

  test("blocks agent from installing unreviewed plugin in a stack and enforces CSRF for cookies", async () => {
    const { call } = makeFixture({
      alpha: makeMarketDetail("alpha", "1.0.0", { securityStatus: "unreviewed" }),
      beta: makeMarketDetail("beta", "2.0.0"),
    })

    // Cross-origin cookie mutation is rejected by CSRF
    const csrfRes = await call(
      "POST",
      "/api/plugin-stacks",
      sampleStack,
      false,
      { cookie: "ob_session=abc", origin: "https://evil.example" },
    )
    expect(csrfRes?.status).toBe(403)

    const prevRes = await call("POST", "/api/plugin-stacks/preview", {
      manifest: sampleStack,
    })
    const { preview } = (await prevRes!.json()) as {
      preview: { stackReviewDigest: string; hasUnreviewed: boolean }
    }
    expect(preview.hasUnreviewed).toBe(true)

    // Agent is forbidden from installing unreviewed plugins
    const agentAttempt = await call(
      "POST",
      "/api/plugin-stacks/install",
      {
        manifest: sampleStack,
        stackReviewDigest: preview.stackReviewDigest,
        confirm: true,
        allowUnreviewed: true,
      },
      true,
    )
    expect(agentAttempt?.status).toBe(403)

    // Human without allowUnreviewed gets 409
    const humanNoFlag = await call("POST", "/api/plugin-stacks/install", {
      manifest: sampleStack,
      stackReviewDigest: preview.stackReviewDigest,
      confirm: true,
      allowUnreviewed: false,
    })
    expect(humanNoFlag?.status).toBe(409)

    // Human with explicit allowUnreviewed succeeds
    const humanOk = await call("POST", "/api/plugin-stacks/install", {
      manifest: sampleStack,
      stackReviewDigest: preview.stackReviewDigest,
      confirm: true,
      allowUnreviewed: true,
    })
    expect(humanOk?.status).toBe(200)
  })

  test("handles partial failure and tour target discovery", async () => {
    const { db, user, call } = makeFixture(
      {
        alpha: makeMarketDetail("alpha", "1.0.0"),
        beta: makeMarketDetail("beta", "2.0.0"),
      },
      "beta",
    )

    const targetsRes = await call(
      "GET",
      "/api/plugin-stacks/tour-targets?plugins=alpha,beta",
    )
    expect(targetsRes?.status).toBe(200)
    const targetsJson = (await targetsRes!.json()) as {
      plugins: { pluginId: string; appPages: unknown[]; targets: unknown[] }[]
    }
    expect(targetsJson.plugins).toHaveLength(2)
    expect(targetsJson.plugins[0].targets).toHaveLength(1)
    expect(targetsJson.plugins[1].appPages).toHaveLength(1)

    const prevRes = await call("POST", "/api/plugin-stacks/preview", {
      manifest: sampleStack,
    })
    const { preview } = (await prevRes!.json()) as {
      preview: { stackReviewDigest: string }
    }
    const partialRes = await call("POST", "/api/plugin-stacks/install", {
      manifest: sampleStack,
      stackReviewDigest: preview.stackReviewDigest,
      confirm: true,
    })
    expect(partialRes?.status).toBe(200)
    const body = (await partialRes!.json()) as {
      operation: { state: string; steps: { pluginId: string; state: string }[] }
    }
    expect(body.operation.state).toBe("partial")
    expect(body.operation.steps.find((s) => s.pluginId === "alpha")?.state).toBe(
      "completed",
    )
    expect(body.operation.steps.find((s) => s.pluginId === "beta")?.state).toBe(
      "failed",
    )
    // On partial failure where the stack's install tour cannot run, alpha's own install
    // trigger must NOT remain suppressed (M3 regression).
    const tourState = JSON.parse(
      db.getSetting(`tour:${user.id}`) ?? "{}",
    ) as { seen?: string[] }
    expect(tourState.seen ?? []).not.toContain("plugin.alpha.welcome@1")
  })

  test("publish sends init.json, market catches migration_missing, layout merges existing pages, and re-sync enables disabled plugins", async () => {
    const { db, user, enabledPlugins, marketCalls, call } = makeFixture({
      alpha: makeMarketDetail("alpha", "1.0.0"),
      beta: makeMarketDetail("beta", "2.0.0"),
    })

    // Seed a valid pre-existing /apps layout before installing
    const existingLayout = JSON.stringify({
      pages: [{ items: [{ type: "app", key: "other:home" }] }],
    })
    expect(validateDashboardLayout(existingLayout)).toBeNull()
    db.setDashboardLayout(user.id, existingLayout)

    // Create, update, export, import, validate
    expect((await call("POST", "/api/plugin-stacks", sampleStack))?.status).toBe(201)
    expect(
      (
        await call("PUT", "/api/plugin-stacks/research-flow", {
          manifest: { ...sampleStack, version: "1.0.1" },
        })
      )?.status,
    ).toBe(200)
    const expRes = await call("GET", "/api/plugin-stacks/research-flow/export")
    expect(expRes?.status).toBe(200)
    const exported = (await expRes!.json()) as PluginStackManifest
    expect(exported.version).toBe("1.0.1")

    const valRes = await call("POST", "/api/plugin-stacks/validate", {
      manifest: exported,
    })
    expect(valRes?.status).toBe(200)

    // Publish uses init.json (C1 regression test)
    const pubRes = await call("POST", "/api/plugin-stacks/research-flow/publish", {
      notes: "v1.0.1 release",
    })
    expect(pubRes?.status).toBe(201)
    const pubCall = marketCalls.find((c) => c.path === "/api/stacks" && c.init?.method === "POST")
    expect(pubCall?.init?.json).toBeTruthy()

    // Market listing gracefully degrades on 503 migration_missing HttpError (C1 regression test)
    const mktRes = await call("GET", "/api/plugin-stacks/market?q=test")
    expect(mktRes?.status).toBe(200)
    const mktJson = (await mktRes!.json()) as { stacks: unknown[]; unavailable?: string }
    expect(mktJson.stacks).toEqual([])
    expect(mktJson.unavailable).toBeTruthy()

    // Malformed percent-encoding returns 400
    expect((await call("GET", "/api/plugin-stacks/%E0%A4%A"))?.status).toBe(400)

    // Install asynchronously (202) and confirm layout stays valid (C2 regression test)
    const prev1 = (await (
      await call("POST", "/api/plugin-stacks/preview", { stackId: "research-flow" })
    )!.json()) as { preview: { stackReviewDigest: string } }

    // Mutating tours breaks stackReviewDigest (H3 regression test)
    const tampered = await call("POST", "/api/plugin-stacks/install", {
      manifest: { ...exported, layoutFolder: "Hacked" },
      stackReviewDigest: prev1.preview.stackReviewDigest,
      confirm: true,
    })
    expect(tampered?.status).toBe(409)

    const instRes = await call("POST", "/api/plugin-stacks/install", {
      stackId: "research-flow",
      operationId: "op-async-test-1",
      stackReviewDigest: prev1.preview.stackReviewDigest,
      confirm: true,
      async: true,
    })
    expect(instRes?.status).toBe(202)
    await new Promise((r) => setTimeout(r, 30))
    const statusRes = await call("GET", "/api/plugin-stacks/install-status/op-async-test-1")
    const statusJson = (await statusRes!.json()) as { operation: { state: string } }
    expect(statusJson.operation.state).toBe("completed")
    expect(validateDashboardLayout(db.dashboardLayout(user.id))).toBeNull()
    expect(db.dashboardLayout(user.id)).toContain("other:home")
    expect(db.dashboardLayout(user.id)).toContain("Research")

    // Replaying same operationId with different payload returns 409 (H1 regression test)
    const replayConflict = await call("POST", "/api/plugin-stacks/install", {
      stackId: "research-flow",
      operationId: "op-async-test-1",
      stackReviewDigest: prev1.preview.stackReviewDigest,
      confirm: false,
    })
    expect(replayConflict?.status).toBe(409)

    // Disable alpha, then re-sync re-enables it (H2 regression test)
    db.setInstalledPluginEnabled(user.id, "alpha", false)
    const prev2 = (await (
      await call("POST", "/api/plugin-stacks/preview", {
        stackId: "research-flow",
        source: "installed",
      })
    )!.json()) as {
      preview: { stackReviewDigest: string; members: { pluginId: string; status: string }[] }
    }
    expect(prev2.preview.members.find((m) => m.pluginId === "alpha")?.status).toBe("enable")
    const resync = await call("POST", "/api/plugin-stacks/install", {
      stackId: "research-flow",
      source: "installed",
      operationId: "op-resync-1",
      stackReviewDigest: prev2.preview.stackReviewDigest,
      confirm: true,
    })
    expect(resync?.status).toBe(200)
    expect(enabledPlugins).toContain("alpha")
    expect(db.installedPlugin(user.id, "alpha")?.enabled).toBe(true)

    // Delete saved stack
    expect((await call("DELETE", "/api/plugin-stacks/research-flow"))?.status).toBe(200)
  })

  test("enforces needsMessageConsent under auto policy and decouples paid + unreviewed checks", async () => {
    const { db, user, marketCalls, call } = makeFixture({
      alpha: makeMarketDetail("alpha", "1.0.0", {
        manifest: {
          permissions: {
            messages: { read: true, events: ["message.received"] },
          },
        },
      }),
      beta: makeMarketDetail("beta", "2.0.0", {
        securityStatus: "unreviewed",
        priceCents: 999,
      }),
    })
    db.setSetting("plugin_install_policy", "auto")

    const prevRes = await call("POST", "/api/plugin-stacks/preview", {
      manifest: sampleStack,
    })
    const { preview } = (await prevRes!.json()) as {
      preview: {
        stackReviewDigest: string
        hasMessageConsent: boolean
        hasUnreviewed: boolean
        hasPaidUnlicensed: boolean
        requiresConfirmation: boolean
        members: { pluginId: string; status: string; unreviewed: boolean; needsMessageConsent: boolean }[]
      }
    }
    expect(preview.hasMessageConsent).toBe(true)
    expect(preview.hasUnreviewed).toBe(true)
    expect(preview.hasPaidUnlicensed).toBe(true)
    expect(preview.requiresConfirmation).toBe(true)
    const betaMember = preview.members.find((m) => m.pluginId === "beta")
    expect(betaMember?.status).toBe("needs_market_key")
    expect(betaMember?.unreviewed).toBe(true)

    // Even excluding optional beta under policy=auto, alpha still requires confirm:true due to message consent
    const noConfirm = await call("POST", "/api/plugin-stacks/install", {
      manifest: sampleStack,
      stackReviewDigest: preview.stackReviewDigest,
      excludePlugins: ["beta"],
      confirm: false,
    })
    expect(noConfirm?.status).toBe(409)

    // Upgrading pre-existing alpha does not steal originatedPlugins ownership
    db.createInstalledPlugin({
      id: crypto.randomUUID(),
      userId: user.id,
      pluginId: "alpha",
      version: "0.9.0",
      enabled: true,
      readme: null,
      source: "marketplace",
      localPath: null,
      manifest: JSON.stringify(makeMarketDetail("alpha", "0.9.0").manifest),
      applied: JSON.stringify({}),
      createdAt: 1,
      updatedAt: 1,
    })
    const prevUpgrade = (await (
      await call("POST", "/api/plugin-stacks/preview", { manifest: sampleStack })
    )!.json()) as { preview: { stackReviewDigest: string } }
    const upgRes = await call("POST", "/api/plugin-stacks/install", {
      manifest: sampleStack,
      stackReviewDigest: prevUpgrade.preview.stackReviewDigest,
      excludePlugins: ["beta"],
      confirm: true,
    })
    expect(upgRes?.status).toBe(200)
    const upgJson = (await upgRes!.json()) as {
      operation: { installedStack: { originatedPlugins: string[] } }
    }
    expect(upgJson.operation.installedStack.originatedPlugins).not.toContain("alpha")
    expect(ensureLayoutFolder(db, user.id, "EmptyCheck", [])).toBe(false)

    // DB public_origin allows same-origin HTTPS cookie mutation behind reverse proxy (H2 regression)
    db.setSetting("public_origin", "https://bot.example")
    const httpsCookieReq = new Request("http://bot.example/api/plugin-stacks/validate", {
      method: "POST",
      headers: {
        host: "bot.example",
        "x-forwarded-proto": "https",
        cookie: "ob_session=abc",
        origin: "https://bot.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ manifest: sampleStack, offline: true }),
    })
    const httpsRes = await handlePluginStacks(
      httpsCookieReq,
      new URL(httpsCookieReq.url),
      db,
      user,
      { emit() {} },
      undefined,
      false,
    )
    expect(httpsRes?.status).toBe(200)

    // JSON null body returns 400 cleanly (H3 regression)
    const nullBodyRes = await call("POST", "/api/plugin-stacks/preview", null)
    expect(nullBodyRes?.status).toBe(400)

    // Excluding all optional plugins returns 400 cleanly (M3 regression)
    const allOptStack: PluginStackManifest = {
      ...sampleStack,
      id: "all-optional",
      plugins: [{ pluginId: "beta", optional: true }],
      tours: undefined,
    }
    const optPrev = (await (
      await call("POST", "/api/plugin-stacks/preview", { manifest: allOptStack })
    )!.json()) as { preview: { stackReviewDigest: string } }
    const emptySel = await call("POST", "/api/plugin-stacks/install", {
      manifest: allOptStack,
      stackReviewDigest: optPrev.preview.stackReviewDigest,
      excludePlugins: ["beta"],
      confirm: true,
    })
    expect(emptySel?.status).toBe(400)

    // Path-traversal / malformed IDs fail locally with zero upstream Marketplace calls
    const beforeMarketCount = marketCalls.length
    const badMarketId = await call("GET", "/api/plugin-stacks/market/..%2fplugins")
    expect(badMarketId?.status).toBe(400)
    const badMarketChars = await call("GET", "/api/plugin-stacks/market/BAD_ID")
    expect(badMarketChars?.status).toBe(400)
    expect(marketCalls.length).toBe(beforeMarketCount)

    const badTargetRes = await call(
      "GET",
      "/api/plugin-stacks/tour-targets?plugins=..,alpha",
    )
    expect(badTargetRes?.status).toBe(200)
    const badTargetJson = (await badTargetRes!.json()) as {
      plugins: { pluginId: string }[]
      errors: { pluginId: string; error: string }[]
    }
    expect(badTargetJson.plugins.map((p) => p.pluginId)).toEqual(["alpha"])
    expect(badTargetJson.errors).toEqual([
      { pluginId: "..", error: "invalid plugin id" },
    ])
  })
})

test("a stack carrying reviewed native controls cannot bypass the auto-policy consent gate", async () => {
  const {db,call} = makeFixture({
    alpha: makeMarketDetail("alpha","1.0.0",{manifest:{
      compatibility:{minApiVersion:"1.7.0"},
      permissions:{dashboardActions:["chat.dictate"]},
      files:[{name:"server.ts",source:"server.ts",exec:false}],
      dashboard:{pages:{entry:"server.ts"},tabs:[{id:"main",title:"Main",kind:"app"}]},
    }}),
    beta: makeMarketDetail("beta","1.0.0"),
  })
  db.setSetting("plugin_install_policy","auto")
  const res = await call("POST","/api/plugin-stacks/preview",{manifest: sampleStack})
  const {preview} = await res!.json() as {preview:{members:{pluginId:string}[];stackReviewDigest:string}}
  expect(preview).toMatchObject({hasMessageConsent:true,requiresConfirmation:true})
  expect(preview.members.find(m=>m.pluginId==="alpha")).toMatchObject({needsMessageConsent:true})
  expect((await call("POST","/api/plugin-stacks/install",{
    manifest:sampleStack,stackReviewDigest:preview.stackReviewDigest,confirm:false,
  }))?.status).toBe(409)
})
