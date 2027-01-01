import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { type Db, openDatabase } from "@open-bot/db"
import { validatePluginManifest } from "@open-bot/plugin-kit"
import * as docker from "./docker"
import { dependencyReport } from "./plugin-dependencies"
import { HttpError } from "./http-error"
import { managedPlugin } from "./pack-plugin-state"
import {
  importSnapshot,
  type PackPlugin,
  snapshotPlugin,
  syncPackPlugins,
  validatePackPlugin,
} from "./pack-plugins"
import * as local from "./plugin-local"
import * as revision from "./plugin-revision"
import * as plugins from "./plugins"
import {
  applyPluginInstall,
  applyPluginUninstall,
  reapplyPluginSetup,
  setPluginEnabled,
} from "./plugins-apply"
import { saveTeamConfig } from "./team"

const pin = { id: "weather-pro", version: "1.0.0" }
// What the marketplace serves and what an ordinary install keeps: as published,
// with every optional section left out.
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
// What the validator returns today: the same release with its defaults named.
const manifest = parsed.manifest
const approved = (served: typeof manifest) => ({
  plugin: {
    ...served,
    status: "approved" as const,
    downloads: 0,
    createdAt: 1,
    updatedAt: 1,
  },
  manifest: served,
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
const personalInstall = (
  over: Partial<Parameters<Db["createInstalledPlugin"]>[0]> = {},
) =>
  db.createInstalledPlugin({
    id: "personal",
    userId: "member",
    pluginId: pin.id,
    version: pin.version,
    manifest: JSON.stringify(manifest),
    source: "marketplace",
    readme: null,
    applied: "{}",
    enabled: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  })
let db: Db
// The catalog as a published required pack granting `pins` to everyone —
// where a sync's pins always come from — and the pack deleted.
function grantPack(pins: PackPlugin[]) {
  const content = {
    name: "Ops",
    description: "",
    dependencies: [],
    priority: 0,
    personas: [],
    plugins: pins,
    resources: {},
  }
  db.setSetting(
    "team-packs:v1",
    JSON.stringify({
      version: 1,
      groups: [],
      creators: [],
      packs: [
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
      ],
    }),
  )
}
const releasePack = () =>
  db.setSetting(
    "team-packs:v1",
    JSON.stringify({ version: 1, groups: [], packs: [], creators: [] }),
  )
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
  spyOn(docker, "syncPluginAuth").mockResolvedValue(true)
})
afterEach(() => {
  mock.restore()
})

test("a checkout snapshot waits for the page bundle and rejects a failed build", async () => {
  const result = validatePluginManifest({
    ...published,
    dashboard: { pages: { entry: "server.ts" } },
    files: [{ name: "server.ts", source: "server.ts", exec: false }],
  })
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  const path = "/home/agent/plugins-create/weather-pro"
  spyOn(revision, "pluginRevision").mockResolvedValue({
    manifest: result.manifest,
    path,
    readme: null,
    files: new Map(),
    revision: "rev",
    snapshot: "/tmp/frozen",
  })
  spyOn(local, "readLocalPluginConfigGuide").mockResolvedValue(null)
  const file = {
    name: "server.ts",
    content: 'export { servePlugin } from "@open-bot/plugin-server"',
    exec: false,
  }
  const read = spyOn(local, "readLocalPluginFiles").mockResolvedValue([file])
  const frozen = await snapshotPlugin(db, "admin", path)
  const raw = db.getSetting(`pack_snapshot:${frozen.snapshot}`)!
  expect(JSON.parse(raw).files[0]).toMatchObject({
    content: expect.stringContaining("@open-bot/plugin-server"),
    usesPluginServer: true,
  })
  read.mockResolvedValue([{ ...file, content: 'import "./undeclared"' }])
  await expect(snapshotPlugin(db, "admin", path)).rejects.toMatchObject({
    code: "page_build_failed",
  })
  expect(db.getSetting(`pack_snapshot:${frozen.snapshot}`)).toBe(raw)
})

test("admin snapshot survives source removal and boot; overlap, retry, lifecycle locks and last-grant disable", async () => {
  const source = {
    ...manifest,
    files: [{ name: "data.txt", source: "data.txt", exec: false }],
  }
  const loaded = {
    manifest: source,
    path: "/home/agent/plugins-create/weather-pro",
    readme: null,
  }
  db.createInstalledPlugin({
    id: "own",
    userId: "admin",
    pluginId: pin.id,
    version: pin.version,
    manifest: JSON.stringify(source),
    source: "local",
    localPath: loaded.path,
    readme: null,
    applied: "{}",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  db.setPluginSetting("admin", pin.id, "city", "private-city")
  await expect(snapshotPlugin(db, "member", pin.id)).rejects.toThrow(
    "administrator",
  )
  spyOn(local, "readLocalPluginManifest").mockResolvedValue(loaded)
  spyOn(revision, "checkoutRevision").mockResolvedValue({
    ...loaded,
    files: new Map(),
    revision: "rev",
    snapshot: "/tmp/frozen",
  })
  spyOn(local, "readLocalPluginConfigGuide").mockResolvedValue(null)
  const file = { name: "data.txt", content: "original", exec: false }
  const read = spyOn(local, "readLocalPluginFiles").mockResolvedValue([file])
  const frozen = await snapshotPlugin(db, "admin", pin.id)
  const raw = db.getSetting(`pack_snapshot:${frozen.snapshot}`)!
  const destination = openDatabase(":memory:")
  expect(() => importSnapshot(destination, frozen, raw + " ")).toThrow(
    "Invalid frozen payload",
  )
  importSnapshot(destination, frozen, raw)
  validatePackPlugin(destination, {
    ...frozen,
    settings: { city: { mode: "enforced", value: "Berlin" } },
  })
  expect(
    destination.getSetting(`pack_snapshot:${frozen.snapshot}`),
  ).not.toContain("private-city")
  destination.close()
  expect(frozen.snapshot).toBeTruthy()
  validatePackPlugin(db, frozen)
  expect(() => validatePackPlugin(db, { ...frozen, version: "2.0.0" })).toThrow(
    "snapshot",
  )
  db.deleteInstalledPlugin("admin", pin.id)
  read.mockRejectedValue(Error("checkout gone"))
  const write = spyOn(docker, "syncPluginTools").mockResolvedValue(true)
  grantPack([frozen])
  await Promise.all([
    syncPackPlugins(db, "member", [frozen, frozen]),
    syncPackPlugins(db, "member", [frozen]),
  ])
  expect(write).toHaveBeenCalledTimes(1)
  await reapplyPluginSetup(db, "member")
  expect(write).toHaveBeenCalledTimes(2)
  expect(write).toHaveBeenLastCalledWith("member", pin.id, [file])
  expect(JSON.stringify(db.pluginSettings("member", pin.id))).not.toContain(
    "private-city",
  )
  const row = db.installedPlugin("member", pin.id)!
  const user = db.userById("member")!
  await expect(setPluginEnabled(db, user, row, false)).rejects.toThrow(
    "managed",
  )
  await expect(applyPluginUninstall(db, user, row)).rejects.toThrow("managed")
  await expect(
    applyPluginInstall(db, user, {
      ...pin,
      manifest,
      status: "approved",
      readme: null,
      downloads: 0,
    }),
  ).rejects.toThrow("managed")
  db.setPluginSetting("member", pin.id, "city", "London")
  // The pack stops providing it; the next sync retires the install.
  releasePack()
  await syncPackPlugins(db, "member", [])
  expect(db.installedPlugin("member", pin.id)?.enabled).toBe(false)
  await expect(setPluginEnabled(db, user, row, true)).rejects.toThrow(
    "no longer provides it to this account",
  )
  grantPack([frozen])
  await syncPackPlugins(db, "member", [frozen])
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: row.id,
    enabled: true,
  })
  expect(db.pluginSettings("member", pin.id)[0]?.value).toBe("London")
})

test("a newly installed marketplace pack pin keeps the exact release's configuration review", async () => {
  const contract = validatePluginManifest({
    ...published,
    compatibility: { minApiVersion: "1.13.0" },
    configuration: {
      workflows: [{ id: "forecast", settings: ["city"], vault: [], checks: ["preview"] }],
      optionalSettings: [],
      optionalVault: [],
      cases: [{ id: "preview", kind: "owner", outcome: "The chosen city is visible." }],
    },
  })
  if (!contract.ok) throw Error(JSON.stringify(contract.issues))
  spyOn(plugins, "fetchDetail").mockResolvedValue(approved(contract.manifest))
  grantPack([pin])
  await syncPackPlugins(db, "member", [pin])
  const row = db.installedPlugin("member", pin.id)!
  expect(row.source).toBe("marketplace")
  expect(row.applied.configuration?.reviewed).toBe(true)
})

test("refuses version and binding conflicts, unapproved, failed review and individual premium", async () => {
  const sync = () => syncPackPlugins(db, "member", [pin])
  expect(() => validatePackPlugin(db, { ...pin, version: "beta" })).toThrow(
    "stable",
  )
  await expect(
    syncPackPlugins(db, "member", [pin, { ...pin, version: "2.0.0" }]),
  ).rejects.toThrow("conflict")
  await expect(
    syncPackPlugins(db, "member", [pin, { ...pin, scope: "pack" }]),
  ).rejects.toThrow("conflict")
  const detail = {
    plugin: {
      ...manifest,
      status: "pending" as "pending" | "approved",
      downloads: 0,
      createdAt: 1,
      updatedAt: 1,
      priceCents: 0,
    },
    manifest,
    readme: null,
    versions: [
      {
        version: pin.version,
        securityStatus: "concern",
        createdAt: 1,
        notes: null,
      },
    ],
  }
  spyOn(plugins, "fetchDetail").mockResolvedValue(detail)
  await expect(sync()).rejects.toThrow("approved")
  detail.plugin.status = "approved"
  await expect(sync()).rejects.toThrow("review")
  detail.versions[0].securityStatus = "pass"
  detail.plugin.priceCents = 999
  await expect(sync()).rejects.toThrow("organization")
  expect(db.installedPlugins("member")).toHaveLength(0)
  detail.plugin.priceCents = 0
  await sync()
  expect(db.installedPlugin("member", pin.id)?.enabled).toBe(true)
})

test("personal install keeps identity and previous disabled choice", async () => {
  db.createInstalledPlugin({
    id: "personal",
    userId: "member",
    pluginId: pin.id,
    version: pin.version,
    manifest: JSON.stringify(manifest),
    source: "marketplace",
    readme: null,
    applied: "{}",
    enabled: false,
    createdAt: 1,
    updatedAt: 1,
  })
  spyOn(plugins, "fetchDetail").mockResolvedValue({
    plugin: {
      ...manifest,
      status: "approved",
      downloads: 0,
      createdAt: 1,
      updatedAt: 1,
    },
    manifest,
    readme: null,
    versions: [
      {
        version: pin.version,
        securityStatus: "pass",
        createdAt: 1,
        notes: null,
      },
    ],
  })
  await expect(
    syncPackPlugins(db, "member", [{ ...pin, version: "2.0.0" }]),
  ).rejects.toThrow("conflict")
  await syncPackPlugins(db, "member", [pin])
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: "personal",
    enabled: true,
  })
  await syncPackPlugins(db, "member", [])
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: "personal",
    enabled: false,
  })
  expect(managedPlugin(db, "member", pin.id)).toBeNull()
})

// The marketplace as an update finds it: the listing answers with every
// release, a pinned one with its own manifest.
const serves = (latest: string) =>
  spyOn(plugins, "fetchDetail").mockImplementation(
    async (_db, _id, version) => {
      const current = version ?? latest
      return {
        plugin: {
          ...manifest,
          version: current,
          status: "approved",
          downloads: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        manifest: { ...manifest, version: current },
        readme: null,
        versions: ["2.0.0", "1.0.0"].map((v) => ({
          version: v,
          securityStatus: "pass",
          createdAt: 1,
          notes: null,
        })),
      }
    },
  )

test("an install the pack adopted follows it to the release it moves to, and stays the person's", async () => {
  // Before: the pack's move met the adopted install as a version conflict
  // with a personal choice, and the person could not resolve it themselves —
  // the install is held, so neither update nor uninstall answers them.
  serves("2.0.0")
  personalInstall()
  await syncPackPlugins(db, "member", [pin])
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: "personal",
    version: "1.0.0",
    enabled: true,
  })
  const next = { ...pin, version: "2.0.0" }
  await syncPackPlugins(db, "member", [next])
  // The same install, on the pack's release, still the person's.
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: "personal",
    version: "2.0.0",
    enabled: true,
  })
  expect(managedPlugin(db, "member", pin.id)).toMatchObject({
    personalEnabled: false,
  })
  // The pack leaves: the person keeps the install, on the release the pack
  // last provided, switched off as they had it.
  await syncPackPlugins(db, "member", [])
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: "personal",
    version: "2.0.0",
    enabled: false,
  })
  expect(managedPlugin(db, "member", pin.id)).toBeNull()
})

test("an adopted install still refuses a change of source, and a release that did not pass", async () => {
  const market = serves("2.0.0")
  personalInstall()
  await syncPackPlugins(db, "member", [pin])
  // Another release of the same source is the pack's to move; another source
  // replaces what the person installed, and is refused as before.
  await expect(
    syncPackPlugins(db, "member", [{ ...pin, snapshot: "a".repeat(64) }]),
  ).rejects.toThrow("the sources differ")
  // The marketplace stops vouching for the release the pack moved to.
  market.mockImplementation(async () => {
    throw new HttpError(403, "not approved", "pack_review")
  })
  await expect(
    syncPackPlugins(db, "member", [{ ...pin, version: "2.0.0" }]),
  ).rejects.toThrow("not approved")
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: "personal",
    version: "1.0.0",
  })
})

test("a personal install kept as published is the release the pack pins", async () => {
  // The row keeps the marketplace's manifest as published; the pack holds what
  // the validator returns for it, every optional default named. Same release.
  const market = spyOn(plugins, "fetchDetail").mockResolvedValue(
    approved(published as unknown as typeof manifest),
  )
  personalInstall({ manifest: JSON.stringify(published) })
  await syncPackPlugins(db, "member", [pin])
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: "personal",
    enabled: true,
  })
  expect(managedPlugin(db, "member", pin.id)).toMatchObject({
    personalEnabled: false,
  })
  // Adopted in place: the same row, and the release read exactly once.
  expect(market).toHaveBeenCalledTimes(1)
})

test("a personal checkout install saved before a validator default existed is the snapshot the pack pins", async () => {
  // The loader validates a checkout's manifest on the day it is read; the row
  // of an older install keeps what was stored then.
  const path = "/home/agent/plugins-create/weather-pro"
  const loaded = { manifest, path, readme: null }
  spyOn(local, "readLocalPluginManifest").mockResolvedValue(loaded)
  spyOn(revision, "checkoutRevision").mockResolvedValue({
    ...loaded,
    files: new Map(),
    revision: "rev",
    snapshot: "/tmp/frozen",
  })
  spyOn(local, "readLocalPluginFiles").mockResolvedValue([])
  spyOn(local, "readLocalPluginConfigGuide").mockResolvedValue(null)
  personalInstall({
    id: "author",
    userId: "admin",
    manifest: JSON.stringify(published),
    source: "local",
    localPath: path,
  })
  const frozen = await snapshotPlugin(db, "admin", pin.id)
  personalInstall({
    manifest: JSON.stringify(published),
    source: "local",
    localPath: path,
  })
  await syncPackPlugins(db, "member", [frozen])
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: "personal",
    enabled: true,
  })
  expect(managedPlugin(db, "member", pin.id)).toMatchObject({
    snapshot: frozen.snapshot,
    personalEnabled: false,
  })
})

test("a pack plans providers first and only accepts explicit, exact overrides for its own pins", async () => {
  const consumer = { id: "summary", version: "1.0.0" }
  const pins = [consumer, pin]
  spyOn(plugins, "fetchDetail").mockImplementation(async (_db, id) =>
    approved(
      id === consumer.id
        ? {
            ...manifest,
            ...consumer,
            compatibility: { minApiVersion: "1.3.0" },
            dependencies: { [pin.id]: "2.0.0" },
          }
        : manifest,
    ),
  )
  grantPack(pins)
  await expect(syncPackPlugins(db, "member", pins)).rejects.toThrow(
    /summary needs weather-pro/,
  )
  expect(db.installedPlugins("member")).toHaveLength(0)
  const allowed = [
    { ...consumer, dependencyOverrides: { [pin.id]: pin.version } },
    pin,
  ]
  grantPack(allowed)
  await syncPackPlugins(db, "member", allowed)
  expect(db.installedPlugins("member").map((r) => r.pluginId)).toEqual([
    "weather-pro",
    "summary",
  ])
  expect(dependencyReport(db, "member").locks[0]?.status).toBe("overridden")
  grantPack([])
  await syncPackPlugins(db, "member", [])
  expect(db.installedPlugins("member").every((r) => !r.enabled)).toBe(true)
})

test("a real conflict says what differs and leaves the personal install alone", async () => {
  spyOn(plugins, "fetchDetail").mockResolvedValue(approved(manifest))
  // Another version of the same marketplace release.
  personalInstall()
  await expect(
    syncPackPlugins(db, "member", [{ ...pin, version: "2.0.0" }]),
  ).rejects.toThrow(
    "personal install (1.0.0 from the marketplace) but the pack pins 2.0.0 from the marketplace",
  )
  // Same version, another source: a frozen snapshot never takes over a
  // marketplace install. Refused before the snapshot is read.
  await expect(
    syncPackPlugins(db, "member", [{ ...pin, snapshot: "a".repeat(64) }]),
  ).rejects.toThrow(
    "personal install (1.0.0 from the marketplace) but the pack pins 1.0.0 from a frozen local snapshot",
  )
  // Same version and source, another content.
  db.deleteInstalledPlugin("member", pin.id)
  personalInstall({
    manifest: JSON.stringify({ ...published, description: "Another release." }),
  })
  await expect(syncPackPlugins(db, "member", [pin])).rejects.toThrow(
    "is not the 1.0.0 release the pack pins",
  )
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: "personal",
    enabled: false,
  })
  expect(managedPlugin(db, "member", pin.id)).toBeNull()
})

test("a frozen Team Pack carries the exact dashboard declaration through restore and retirement", async () => {
  const result = validatePluginManifest({
    ...published,
    compatibility: {minApiVersion: "1.7.0"},
    permissions: {dashboardActions: ["chat.dictate"]},
    dashboard: {
      pages: {entry:"server.ts"}, tabs:[{id:"talk",title:"Talk",kind:"app"}],
      nativeCommands:[{id:"talk",action:"chat.dictate"}],
      contributions:[{command:"talk",slot:"chat.composer.actions"}],
    },
    files: [{ name: "server.ts", source: "server.ts", exec: false }],
  })
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  const source = result.manifest
  const loaded = {
    manifest: source,
    path: "/home/agent/plugins-create/weather-pro",
    readme: null,
  }
  db.createInstalledPlugin({
    id: "own",
    userId: "admin",
    pluginId: pin.id,
    version: pin.version,
    manifest: JSON.stringify(source),
    source: "local",
    localPath: loaded.path,
    readme: null,
    applied: "{}",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  spyOn(local, "readLocalPluginManifest").mockResolvedValue(loaded)
  spyOn(revision, "checkoutRevision").mockResolvedValue({
    ...loaded,
    files: new Map(),
    revision: "rev",
    snapshot: "/tmp/frozen",
  })
  spyOn(local, "readLocalPluginConfigGuide").mockResolvedValue(null)
  const file = { name: "server.ts", content: "original", exec: false }
  spyOn(local, "readLocalPluginFiles").mockResolvedValue([file])
  const frozen = await snapshotPlugin(db, "admin", pin.id)
  grantPack([frozen])
  spyOn(docker, "syncPluginTools").mockResolvedValue(true)
  await syncPackPlugins(db,"member",[frozen])
  await reapplyPluginSetup(db,"member")
  const row = db.installedPlugin("member",pin.id)!
  expect(row.manifest).toMatchObject({compatibility:source.compatibility, permissions:{dashboardActions:["chat.dictate"]},
    dashboard:{nativeCommands:source.dashboard!.nativeCommands}})
  expect(row.manifest).not.toHaveProperty("token")
  releasePack()
  await syncPackPlugins(db,"member",[])
  expect(db.installedPlugin("member",pin.id)?.enabled).toBe(false)
})
