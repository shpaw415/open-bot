import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { type Db, openDatabase } from "@open-bot/db"
import { validatePluginManifest } from "@open-bot/plugin-kit"
import * as docker from "./docker"
import { managedPlugin } from "./pack-plugin-state"
import {
  importSnapshot,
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
const parsed = validatePluginManifest({
  ...pin,
  name: "Weather Pro",
  description: "Weather lookups.",
  author: "open-bot",
  repo: "shpaw415/weather-pro",
  category: "utilities",
  tags: [],
  configs: [{ key: "city", label: "City", def: "Paris" }],
})
if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
const manifest = parsed.manifest
let db: Db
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
  await syncPackPlugins(db, "member", [])
  expect(db.installedPlugin("member", pin.id)?.enabled).toBe(false)
  await expect(setPluginEnabled(db, user, row, true)).rejects.toThrow("managed")
  await syncPackPlugins(db, "member", [frozen])
  expect(db.installedPlugin("member", pin.id)).toMatchObject({
    id: row.id,
    enabled: true,
  })
  expect(db.pluginSettings("member", pin.id)[0]?.value).toBe("London")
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
