import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { type Db, type User, openDatabase } from "@open-bot/db"
import {
  validatePluginManifest,
  type PluginStackManifest,
} from "@open-bot/plugin-kit"
import * as dockerModule from "./docker"
import { HttpError } from "./http-error"
import { previewStackInstall } from "./plugin-stack-install"
import { managedPlugin, saveManagedPlugin } from "./pack-plugin-state"
import { type PackPlugin } from "./pack-plugins"
import { catalog, catalogKey, packHold } from "./pack-state"
import { reconcile, receipt } from "./pack-sync"
import { handlePlugins } from "./plugins"
import {
  applyPluginInstall,
  applyPluginUninstall,
  type MarketplaceEntry,
  setPluginEnabled,
} from "./plugins-apply"
import * as plugins from "./plugins"
import { saveTeamConfig } from "./team"

// The install and uninstall paths resolve the desktop viking endpoint and
// write the plugin's config file; these tests run without a desktop.
mock.module("./docker", () => ({
  ...dockerModule,
  endpoint: async () => "http://viking.test:1933",
  syncPluginAuth: async () => true,
}))

const pin = { id: "weather-pro", version: "1.0.0" }
// What the marketplace serves and what an ordinary install keeps: as
// published, with every optional section left out.
const published = {
  ...pin,
  name: "Weather Pro",
  description: "Weather lookups.",
  author: "open-bot",
  repo: "shpaw415/weather-pro",
  category: "utilities",
  tags: [],
  configs: [{ key: "city", label: "City", def: "Paris" }],
}
const parsed = validatePluginManifest(published)
if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
const manifest = parsed.manifest
const approved = () => ({
  plugin: {
    ...manifest,
    status: "approved" as const,
    downloads: 0,
    createdAt: 1,
    updatedAt: 1,
  },
  manifest,
  readme: null,
  versions: [
    {
      version: pin.version,
      securityStatus: "pass" as const,
      createdAt: 1,
      notes: null,
    },
  ],
})
const entry = (): MarketplaceEntry => ({
  ...pin,
  manifest,
  status: "approved",
  readme: null,
  downloads: 0,
})

let db: Db
let member: User
// The catalog as a published required pack granting `plugins` to everyone.
function grant(plugins: PackPlugin[], dependencies: string[] = []) {
  const content = {
    name: "Ops",
    description: "",
    dependencies,
    priority: 0,
    personas: [],
    plugins,
    resources: {},
  }
  const c = catalog(db)
  c.packs = [
    ...c.packs.filter((p) => p.id !== "ops"),
    {
      id: "ops",
      draft: content,
      live: 1,
      history: [{ content, actor: "admin", at: 1 }],
      targets: ["*"],
      editors: [],
      managers: [],
      requests: [],
      mode: "required",
      discoverable: true,
      auto: false,
      choices: {},
      inherit: [],
    },
  ]
  c.version++
  db.setSetting(catalogKey, JSON.stringify(c))
}
// The pack is deleted, as far as the catalog is concerned.
const release = () =>
  db.setSetting(
    catalogKey,
    JSON.stringify({ version: 1, groups: [], packs: [], creators: [] }),
  )
// What runs after a pack change, every 60 s and at a desktop's wake: the
// sync that gives an account the packs the catalog grants it.
const sync = () => reconcile(db, catalog(db), "member", true, true)
const path = `/api/plugins/installed/${pin.id}`
function call(method: string, route: string, body?: unknown) {
  const url = new URL(`http://control.test${route}`)
  const req = new Request(url, {
    method,
    ...(body !== undefined
      ? {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        }
      : {}),
  })
  return handlePlugins(req, url, db, member, { emit: () => {} })
}
// The refusal a promise rejects with, or a failure of the test.
async function refusal(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof HttpError) return error
    throw error
  }
  throw Error("expected a refusal")
}

beforeEach(() => {
  db = openDatabase(":memory:")
  saveTeamConfig(db, { mode: "team" })
  for (const id of ["admin", "member"])
    db.createUser({
      id,
      email: `${id}@localhost`,
      role: id === "admin" ? "admin" : "user",
      passwordHash: "hash",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
  member = db.userById("member")!
  spyOn(plugins, "fetchDetail").mockImplementation(async () => approved())
})
afterEach(() => {
  mock.restore()
})

test("#421 a first-contact mismatch stays personal and can still be removed", async () => {
  await applyPluginInstall(db, member, entry())
  grant([{ ...pin, version: "2.0.0" }])
  await sync()
  expect(receipt(db, member.id)).toMatchObject({
    state: "failed", error: expect.stringContaining("versions differ"),
  })
  expect(packHold(db, member.id, pin.id)).toBeNull()
  expect((await call("DELETE", path))?.ok).toBe(true)
  expect(db.installedPlugin(member.id, pin.id)).toBeNull()
})

test("#421 ordinary reconciliation retries an older build's failed adopted pin update", async () => {
  await applyPluginInstall(db, member, entry())
  grant([pin])
  await sync()
  expect(managedPlugin(db, member.id, pin.id)?.personalEnabled).toBe(true)
  const next = { ...pin, version: "2.0.0" }
  const c = catalog(db)
  const pack = c.packs[0]!
  pack.draft.plugins = [next]
  pack.live = 2
  pack.history.push({ content: pack.draft, actor: "admin", at: 2 })
  db.setSetting(catalogKey, JSON.stringify(c))
  // The failed receipt already targets revision 2. No new publish, forced
  // sync, manual uninstall or change to the user's preference is needed.
  db.setSetting(`pack_sync:${member.id}`, JSON.stringify({
    ...receipt(db, member.id), target: "ops@2", state: "failed",
    error: "the versions differ",
  }))
  expect((await call("DELETE", path))?.status).toBe(409)
  const listing = structuredClone(approved())
  listing.plugin.version = listing.manifest.version = next.version
  listing.versions[0]!.version = next.version
  spyOn(plugins, "fetchDetail").mockResolvedValue(listing)
  await reconcile(db, catalog(db), member.id, false, true)
  expect(receipt(db, member.id)).toMatchObject({ state: "synced", applied: "ops@2" })
  expect(db.installedPlugin(member.id, pin.id)?.version).toBe(next.version)
  expect(packHold(db, member.id, pin.id)).toBe("held")
  expect(managedPlugin(db, member.id, pin.id)?.personalEnabled).toBe(true)
})

test("the install of a removed pack can be removed before the sync that retires it has run", async () => {
  grant([pin])
  await sync()
  expect(receipt(db, "member")?.state).toBe("synced")
  expect(db.installedPlugin("member", pin.id)?.enabled).toBe(true)
  expect(packHold(db, "member", pin.id)).toBe("held")

  // While the pack provides it, removing it is the pack's to do.
  const held = await call("DELETE", path)
  expect(held?.status).toBe(409)
  expect(await held?.json()).toMatchObject({
    code: "plugin_managed",
    error: "weather-pro is managed by a team pack",
    next: [
      "a team administrator updates, changes or removes it from the pack",
      "to update it for everyone, an administrator runs ob-pack update (pack skill) or moves it from the pack's contents on the dashboard",
    ],
  })
  expect(db.installedPlugin("member", pin.id)).toBeDefined()

  // The pack is removed while the member's desktop sleeps, so the sync that
  // would retire the install has not run and the stored state is unchanged —
  // the only thing the dashboard used to read, answering "managed by a team
  // pack" for a pack that no longer existed.
  release()
  expect(managedPlugin(db, "member", pin.id)).not.toBeNull()
  expect(managedPlugin(db, "member", pin.id)?.retired).toBeUndefined()
  expect(packHold(db, "member", pin.id)).toBe("released")

  const removed = await call("DELETE", path)
  expect(removed?.status).toBe(200)
  expect(await removed?.json()).toMatchObject({ ok: true })
  expect(db.installedPlugin("member", pin.id)).toBeNull()
  // The lock leaves with the row: the next install is this account's own.
  expect(managedPlugin(db, "member", pin.id)).toBeNull()
  expect(packHold(db, "member", pin.id)).toBeNull()
  await applyPluginInstall(db, member, entry())
  expect(db.installedPlugin("member", pin.id)?.enabled).toBe(true)
  expect(packHold(db, "member", pin.id)).toBeNull()
  // The desktop wakes: the reconcile that would have retired the install
  // finds nothing to retire and takes nothing from the personal copy.
  await sync()
  expect(receipt(db, "member")).toMatchObject({ target: "", state: "synced" })
  expect(db.installedPlugin("member", pin.id)?.enabled).toBe(true)
  expect(packHold(db, "member", pin.id)).toBeNull()
})

test("a released pack renderer stops serving before the retiring sync", async () => {
  grant([pin])
  const row = await applyPluginInstall(db, member, {
    ...entry(),
    manifest: {
      ...manifest, compatibility: {minApiVersion:"1.2.0"},
      files: [{name:"view.html", source:"view.html", exec:false}],
      chat: {renderers:[{id:"diagram", languages:["mermaid"], entry:"view.html"}]},
    },
  }, {files: [{name:"view.html", content:"private", exec:false}]})
  saveManagedPlugin(db, member.id, pin.id, {artifact:null})
  const url = `${path}/chat-renderers/diagram?revision=${row.frameRevision}`
  expect((await call("GET", url))?.status).toBe(200)
  release()
  expect((await call("GET", url))?.status).toBe(404)
})

test("a retired install is removed by its owner, and changed by nothing else", async () => {
  grant([pin])
  await sync()
  release()
  await sync()
  const row = db.installedPlugin("member", pin.id)!
  expect(row.enabled).toBe(false)
  expect(managedPlugin(db, "member", pin.id)).toMatchObject({ retired: true })
  expect(packHold(db, "member", pin.id)).toBe("released")

  // Switching it on, installing over it, switching it off again: each is
  // refused with the way out, and the install is left as it was.
  for (const change of [
    () => setPluginEnabled(db, member, row, true),
    () => setPluginEnabled(db, member, row, false),
    () => applyPluginInstall(db, member, entry()),
  ])
    expect(await refusal(change())).toMatchObject({
      code: "plugin_retired",
      status: 409,
    })
  const enable = await call("POST", `${path}/enable`)
  expect(enable?.status).toBe(409)
  expect(await enable?.json()).toEqual({
    error:
      "weather-pro was installed by a team pack that no longer provides it to this account; it cannot be changed in place",
    code: "plugin_retired",
    next: [
      "ob-plugin remove weather-pro",
      "then install your own copy, or ask a team administrator for the pack again",
    ],
  })
  expect((await call("POST", `${path}/setup`))?.status).toBe(409)
  expect((await call("POST", `${path}/refresh`))?.status).toBe(409)
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: row.id,
    enabled: false,
  })
  // The dashboard is told which of the two it is.
  const listed = await call("GET", "/api/plugins/installed")
  expect((await listed?.json()).plugins[0]).toMatchObject({
    managed: false,
    packReleased: true,
    enabled: false,
  })

  const removed = await call("DELETE", path)
  expect(removed?.status).toBe(200)
  expect(db.installedPlugin("member", pin.id)).toBeNull()
  expect(managedPlugin(db, "member", pin.id)).toBeNull()
  await applyPluginInstall(db, member, entry())
  expect(db.installedPlugin("member", pin.id)?.enabled).toBe(true)
})

test("while a pack holds an install nothing personal changes it", async () => {
  grant([pin])
  await sync()
  const row = db.installedPlugin("member", pin.id)!
  for (const change of [
    () => applyPluginUninstall(db, member, row),
    () => setPluginEnabled(db, member, row, false),
    () => setPluginEnabled(db, member, row, true),
    () => applyPluginInstall(db, member, entry()),
  ])
    expect(await refusal(change())).toMatchObject({
      code: "plugin_managed",
      status: 409,
    })
  expect((await call("POST", `${path}/disable`))?.status).toBe(409)
  // Its own setup and config stay reachable, as before.
  const refresh = await call("POST", `${path}/refresh`)
  expect(refresh?.status).not.toBe(409)
  const listed = await call("GET", "/api/plugins/installed")
  expect((await listed?.json()).plugins[0]).toMatchObject({
    managed: true,
    packReleased: false,
    enabled: true,
  })
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: row.id,
    enabled: true,
  })
})

test("packHold reads the catalog and falls back to the stored state when it cannot", () => {
  expect(packHold(db, "member", pin.id)).toBeNull()
  saveManagedPlugin(db, "member", pin.id, { artifact: null })
  // A state no pack explains: released.
  expect(packHold(db, "member", pin.id)).toBe("released")
  grant([pin])
  expect(packHold(db, "member", pin.id)).toBe("held")
  // Outside team mode no pack applies to anyone.
  saveTeamConfig(db, { mode: "personal" })
  expect(packHold(db, "member", pin.id)).toBe("released")
  saveTeamConfig(db, { mode: "team" })
  // Granted again while its install is still retired: the pack's once more,
  // until the sync switches it back on.
  saveManagedPlugin(db, "member", pin.id, { artifact: null, retired: true })
  expect(packHold(db, "member", pin.id)).toBe("held")
  release()
  expect(packHold(db, "member", pin.id)).toBe("released")
  // A catalog that cannot be read (an unresolved dependency) answers
  // nothing: the stored state decides, as it did before.
  grant([pin], ["ghost"])
  saveManagedPlugin(db, "member", pin.id, { artifact: null })
  expect(packHold(db, "member", pin.id)).toBe("held")
  saveManagedPlugin(db, "member", pin.id, { artifact: null, retired: true })
  expect(packHold(db, "member", pin.id)).toBe("released")
})

test("a stack is told about a released install instead of skipping it as the team's", async () => {
  grant([pin])
  await sync()
  const stack: PluginStackManifest = {
    schemaVersion: 1,
    id: "research-flow",
    name: "Research Flow",
    version: "1.0.0",
    description: "End-to-end research workflow.",
    author: "alice",
    category: "productivity",
    tags: ["research"],
    plugins: [{ pluginId: pin.id, version: pin.version }],
  }
  const deps = {
    fetchPluginDetail: async () => approved(),
    checkLicense: async () => ({
      paid: false,
      licensed: false,
      priceCents: null,
    }),
  }
  const held = await previewStackInstall(db, member, stack, deps)
  expect(held.preview.members[0]).toMatchObject({
    pluginId: pin.id,
    status: "team_managed",
  })
  expect(held.preview.hasBlockers).toBe(false)

  // The pack is gone and the install is disabled: skipped as the team's, the
  // stack would have been installed without a working plugin.
  release()
  await sync()
  const released = await previewStackInstall(db, member, stack, deps)
  expect(released.preview.members[0]).toMatchObject({
    pluginId: pin.id,
    status: "blocked",
    error: expect.stringContaining("no longer provides it to this account"),
  })
  expect(released.preview.hasBlockers).toBe(true)
  // Same answer when the marketplace cannot be reached for it.
  const unreachable = await previewStackInstall(db, member, stack, {
    ...deps,
    fetchPluginDetail: async () => {
      throw Error("missing")
    },
  })
  expect(unreachable.preview.members[0]).toMatchObject({
    status: "blocked",
    name: "Weather Pro",
    error: expect.stringContaining("no longer provides it to this account"),
  })
})

test("a pack's enforced settings bind only while the pack provides the install", async () => {
  grant([pin])
  saveManagedPlugin(db, "member", pin.id, {
    artifact: null,
    settings: { city: { mode: "enforced", value: "Paris" } },
  })
  db.createInstalledPlugin({
    id: "pack",
    userId: "member",
    pluginId: pin.id,
    version: pin.version,
    manifest: JSON.stringify(manifest),
    source: "marketplace",
    readme: null,
    applied: "{}",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  const held = await call("PUT", `${path}/settings`, {
    settings: { city: "London" },
  })
  expect(held?.status).toBe(409)
  expect(await held?.json()).toMatchObject({
    error: "Setting managed by a team pack",
  })
  release()
  const released = await call("PUT", `${path}/settings`, {
    settings: { city: "London" },
  })
  expect(released?.status).toBe(200)
  expect(
    db.pluginSettings("member", pin.id).find((x) => x.key === "city")?.value,
  ).toBe("London")
})
