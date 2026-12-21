// Pinned dev-version installs (report 2026-10-16): `ob-plugin install ID
// --version beta-N` must resolve any listed version, not just the listing's
// latest_version — dev publishes never move latest_version, so comparing
// against it 404ed every pinned dev install even though the marketplace had
// already resolved the exact version row. Needs a marketplace URL and token,
// which are read from env at module load; mock.module("./env") is
// process-global in bun and poisons the rest of the suite, so this file
// self-skips unless configured:
//   OPEN_BOT_MARKETPLACE_URL=http://market.test bun test \
//     apps/control/src/plugins-install-version.test.ts
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { User } from "@open-bot/db"
import { type Db, openDatabase } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import * as dockerModule from "./docker"
import { marketplaceUrl } from "./env"
import * as pluginArtifactModule from "./plugin-artifact"
import { dependencyReport, automaticUpdateAllowed } from "./plugin-dependencies"
import { applyPluginUninstall, setPluginEnabled } from "./plugins-apply"
import { handlePlugins } from "./plugins"
import * as vikingSkillsModule from "./viking-skills"

const run = marketplaceUrl !== ""

const realCreateVikingSkills = vikingSkillsModule.createVikingSkills
type SkillsClient = ReturnType<typeof realCreateVikingSkills>
let fakeSkills: SkillsClient | null = null

if (run) {
  mock.module("./docker", () => ({
    ...dockerModule,
    endpoint: async () => "http://viking.test:1933",
    syncPluginAuth: async () => true,
  }))
  mock.module("./viking-skills", () => ({
    ...vikingSkillsModule,
    createVikingSkills: (
      ...args: Parameters<typeof realCreateVikingSkills>
    ): SkillsClient => fakeSkills ?? realCreateVikingSkills(...args),
  }))
}

function fakeVikingSkills() {
  const client = {
    list: async () => [],
    get: async (name: string) => ({ name, description: "", body: "" }),
    save: async (_input: { name: string; description: string }) => {},
    remove: async (_name: string) => {},
  }
  return client as unknown as SkillsClient
}

function user(): User {
  return {
    id: "a",
    email: "a@localhost",
    passwordHash: "hash",
    role: "user",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
  }
}

function route(path: string, method = "GET", body?: unknown) {
  return {
    req: new Request(`http://control.test${path}`, {
      method,
      ...(body !== undefined
        ? {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
          }
        : {}),
    }),
    url: new URL(`http://control.test${path}`),
  }
}

const hub = { emit: () => {} }

const manifest = {
  id: "weather-pro",
  name: "Weather Pro",
  version: "beta-2",
  description: "Weather lookups.",
  author: "open-bot",
  repo: "shpaw415/open-bot-plugin-weather-pro",
  category: "utilities",
  tags: [],
} as unknown as PluginManifest

function detail(versions: string[]) {
  return {
    plugin: {
      id: "weather-pro",
      name: "Weather Pro",
      // The listing pointer: a dev publish never moves it off the last
      // stable/promoted version.
      version: "1.0.0",
      description: "Weather lookups.",
      author: "open-bot",
      repo: "shpaw415/open-bot-plugin-weather-pro",
      category: "utilities",
      tags: [],
      status: "approved",
      securityStatus: "pass",
      downloads: 3,
      priceCents: 0,
    },
    manifest,
    readme: null,
    versions: versions.map((version, index) => ({
      version,
      stability: version.includes("-") ? "dev" : "stable",
      createdAt: index + 1,
      notes: null,
      securityStatus: "pass",
    })),
  }
}

describe.skipIf(!run)("pinned marketplace install versions", () => {
  let db: Db
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-pin-")), "bot.sqlite"),
    )
    db.createUser(user())
    db.setSetting("marketplace_api_key", "obm_Mx4Bp9Qw7Tk2Zr8Nv5Lj3Hd6Fg1Sy0C_")
    fakeSkills = fakeVikingSkills()
  })

  test("a forged passing Worker update cannot reach artifact download or mutate the installation", async () => {
    const artifact = spyOn(pluginArtifactModule, "fetchPluginArtifact")
    try {
      const data = detail(["beta-2"])
      for (const override of [
        { manifest: { ...manifest, worker: {} } },
        { manifest: { ...manifest, worker: null } },
        { workerReview: { distribution: "enabled" } },
        {
          code: "worker_distribution_disabled",
          workerReview: { distribution: "disabled" },
        },
      ]) {
        globalThis.fetch = (async () =>
          override.code
            ? Response.json(override, { status: 403 })
            : Response.json({
                ...data,
                ...override,
              })) as unknown as typeof fetch
        const { req, url } = route("/api/plugins/install", "POST", {
          pluginId: "weather-pro",
          version: "beta-2",
          confirm: true,
        })
        await expect(
          handlePlugins(req, url, db, user(), hub),
        ).rejects.toMatchObject({
          status: 403,
          code: "worker_distribution_disabled",
        })
        expect(db.installedPlugin("a", "weather-pro")).toBeFalsy()
      }
      expect(artifact).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = originalFetch
      artifact.mockRestore()
    }
  })

  test("accepts a listed version that is not the listing's latest", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(detail(["1.0.0", "beta-1", "beta-2"])), {
        status: 200,
      })) as unknown as typeof fetch
    // The manifest ships no files[]/ui, so the artifact is only touched for
    // CONFIG.md extraction — gated here and expected to be non-fatal.
    const spy = spyOn(
      pluginArtifactModule,
      "fetchPluginArtifact",
    ).mockRejectedValue(new Error("artifact gated for test"))
    try {
      const res = await handlePlugins(
        route("/api/plugins/install", "POST", {
          pluginId: "weather-pro",
          version: "beta-2",
          confirm: true,
        }).req,
        route("/api/plugins/install").url,
        db,
        user(),
        hub,
      )
      const body = (await res?.json()) as {
        error?: string
        plugin?: { version: string }
      }
      expect(body?.error).not.toBe("version beta-2 does not exist")
      expect(res?.status).toBe(200)
      expect(body?.plugin?.version).toBe("beta-2")
      expect(db.installedPlugin("a", "weather-pro")?.version).toBe("beta-2")
    } finally {
      spy.mockRestore()
      globalThis.fetch = originalFetch
    }
  })

  test("plans bind exact reviews, lock installs, guard lifecycle, override, then restore and pin", async () => {
    const one = "1.0.0",
      two = "2.0.0"
    let revision = 1
    let tamper = false
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const id = url.pathname.split("/").pop()!
      if (id === "download") return Response.json({})
      const v = url.searchParams.get("version") || (id === "ledger" ? two : one)
      const listing = detail(id === "ledger" ? [one, two] : [one])
      return Response.json({
        ...listing,
        plugin: { ...listing.plugin, id, version: id === "ledger" ? two : one },
        manifest: {
          ...manifest,
          id,
          version: v,
          ...(id === "invoice"
            ? {
                compatibility: { minApiVersion: "1.3.0" },
                dependencies: { ledger: one },
              }
            : {}),
          ...(id === "ledger" && v === one && tamper
            ? { description: "modified" }
            : {}),
        },
        versions: listing.versions.map((item) => ({
          ...item,
          createdAt: revision,
        })),
      })
    }) as typeof fetch
    async function install(input: Record<string, unknown>) {
      const { req, url } = route("/api/plugins/install", "POST", {
        confirm: true,
        ...input,
      })
      const res = await handlePlugins(
        req,
        url,
        db,
        user(),
        hub,
        undefined,
        true,
      )
      return (await res!.json()) as {
        error?: string
        code?: string
        dependencyPlan?: {
          digest: string
          changes: { id: string }[]
          conflicts: unknown[]
        }
        plugin?: { version: string }
      }
    }
    try {
      const root = { pluginId: "invoice", version: one }
      const preview = await install(root)
      expect(preview.dependencyPlan?.changes.map((c) => c.id)).toEqual([
        "ledger",
        "invoice",
      ])
      expect(db.installedPlugins("a")).toHaveLength(0)
      revision++
      const refreshed = await install({
        ...root,
        dependencyDigest: preview.dependencyPlan!.digest,
      })
      expect(refreshed.code).toBe("dependency_plan")
      expect(db.installedPlugins("a")).toHaveLength(0)
      const result = await install({
        ...root,
        dependencyDigest: refreshed.dependencyPlan!.digest,
      })
      expect(result).toMatchObject({ plugin: { version: one } })
      const ledger = db.installedPlugin("a", "ledger")!
      expect(automaticUpdateAllowed(db, "a", "ledger")).toBe(false)
      await expect(setPluginEnabled(db, user(), ledger, false)).rejects.toThrow(
        /invoice needs ledger/,
      )
      await expect(applyPluginUninstall(db, user(), ledger)).rejects.toThrow(
        /invoice needs ledger/,
      )
      const update = { pluginId: "ledger", version: two }
      const proposed = await install(update)
      expect(proposed.dependencyPlan?.conflicts).toHaveLength(1)
      const approval = {
        ...update,
        dependencyDigest: proposed.dependencyPlan!.digest,
      }
      expect((await install(approval)).code).toBe("dependency_plan")
      expect(
        (await install({ ...approval, override: true })).plugin?.version,
      ).toBe(two)
      const report = dependencyReport(db, "a")
      expect(report.locks[0]?.status).toBe("overridden")
      expect(report.history[0]?.version).toBe(one)
      const rollback = { pluginId: "ledger", rollback: report.history[0]!.id }
      tamper = true
      await expect(install(rollback)).rejects.toThrow(/changed/)
      tamper = false
      const review = await install(rollback)
      expect(
        (
          await install({
            ...rollback,
            dependencyDigest: review.dependencyPlan!.digest,
          })
        ).plugin?.version,
      ).toBe(one)
      expect(dependencyReport(db, "a")).toMatchObject({
        pinned: ["ledger"],
        locks: [{ status: "ok" }],
      })
      expect(dependencyReport(db, "another").locks).toEqual([])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("a failed dependent install restores both cooperating versions and their settings", async () => {
    const one = "1.0.0",
      two = "2.0.0"
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const id = url.pathname.split("/").pop()!
      if (id === "download") return Response.json({})
      const version = url.searchParams.get("version") || two
      const listing = detail([one, two])
      const dependencies =
        id === "report"
          ? { invoice: two, mail: two }
          : id === "invoice"
            ? { ledger: version }
            : {}
      return Response.json({
        ...listing,
        plugin: { ...listing.plugin, id, version: two },
        manifest: {
          ...manifest,
          id,
          version,
          compatibility: { minApiVersion: "1.3.0" },
          dependencies,
          ...(version === one
            ? {
                configs: [
                  { key: "city", label: "City", def: "Paris" },
                  { key: "token", label: "Token", def: "", secret: true },
                ],
              }
            : { configs: [{ key: "token", label: "Public", def: "clean" }] }),
        },
      })
    }) as typeof fetch
    async function install(
      pluginId: string,
      version: string,
      dependencyDigest?: string,
    ) {
      const { req, url } = route("/api/plugins/install", "POST", {
        pluginId,
        version,
        confirm: true,
        dependencyDigest,
      })
      const response = await handlePlugins(
        req,
        url,
        db,
        user(),
        hub,
        undefined,
        true,
      )
      return (await response!.json()) as {
        dependencyPlan?: { digest: string }
        plugin?: { version: string }
      }
    }
    try {
      expect((await install("ledger", one)).plugin?.version).toBe(one)
      expect((await install("invoice", one)).plugin?.version).toBe(one)
      db.setPluginSetting("a", "ledger", "city", "Montreal")
      db.setPluginSetting("a", "ledger", "token", "do-not-store")
      const proposal = await install("report", two)
      const create = db.createInstalledPlugin.bind(db)
      const fail = spyOn(db, "createInstalledPlugin").mockImplementation(row => {
        if (row.pluginId === "report") throw Error("simulated failure")
        return create(row)
      })
      try {
        await expect(
          install("report", two, proposal.dependencyPlan!.digest),
        ).rejects.toThrow(/Restored ledger, invoice/)
      } finally {
        fail.mockRestore()
      }
      expect(db.installedPlugin("a", "ledger")?.version).toBe(one)
      expect(db.installedPlugin("a", "invoice")?.version).toBe(one)
      expect(db.installedPlugin("a", "report")).toBeFalsy()
      expect(db.installedPlugin("a", "mail")?.enabled).toBe(false)
      expect(
        db.pluginSettings("a", "ledger").find((s) => s.key === "city")?.value,
      ).toBe("Montreal")
      expect(db.getSetting("plugin_dependencies:a")).not.toContain(
        "do-not-store",
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("still 404s a version the marketplace does not list", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(detail(["1.0.0", "beta-1"])), {
        status: 200,
      })) as unknown as typeof fetch
    try {
      const res = await handlePlugins(
        route("/api/plugins/install", "POST", {
          pluginId: "weather-pro",
          version: "beta-9",
          confirm: true,
        }).req,
        route("/api/plugins/install").url,
        db,
        user(),
        hub,
      )
      expect(res?.status).toBe(404)
      expect(await res?.json()).toMatchObject({
        error: "version beta-9 does not exist",
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
