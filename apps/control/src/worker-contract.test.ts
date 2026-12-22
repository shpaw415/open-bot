import { expect, test } from "bun:test"
import type { Db, InstalledPlugin, User } from "@open-bot/db"
import { parsePluginManifest } from "@open-bot/plugin-kit"
import invoicing from "../../../examples/plugin-services/invoicing/open-bot.plugin.json"
import intake from "../../../examples/workers/intake/open-bot.plugin.json"
import { sha256 } from "./passwords"
import { edges, installedGraph } from "./plugin-dependencies"
import { deployPlugin } from "./plugin-deployment"
import { handlePlugins } from "./plugins"
import {
  assertPluginCompatible,
  reapplyPluginConfig,
  reapplyPluginSetup,
  retryPluginSetup,
  setPluginEnabled,
} from "./plugins-apply"

test("Worker IDs remain reserved without satisfying desktop dependencies", async () => {
  const id = intake.id
  const parsed = parsePluginManifest(
    JSON.stringify({
      ...invoicing,
      id,
      dependencies: { other: "1.0.0" },
    }),
  )
  if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
  const target = {
    id,
    manifest: parsed.manifest,
    version: parsed.manifest.version,
    status: "approved" as const,
    readme: null,
    downloads: 0,
  }
  const desktop = {
    pluginId: "reports",
    manifest: { id: "reports", dependencies: { [id]: intake.version } },
    enabled: true,
    applied: {},
  } as unknown as InstalledPlugin
  for (const metadata of [
    { manifest: intake, applied: {} },
    {
      manifest: { id, version: intake.version },
      applied: { worker: { digest: "d", revision: "r" } },
    },
  ]) {
    const row = {
      ...desktop,
      pluginId: id,
      ...metadata,
    } as unknown as InstalledPlugin
    const graph = installedGraph([desktop, row])
    expect(graph.has(id)).toBe(false)
    expect(edges(graph)).toMatchObject([{ provider: id, status: "missing" }])
    const db = { installedPlugins: () => [row] } as unknown as Db
    await expect(
      deployPlugin(
        db,
        { id: "owner" } as User,
        {},
        target,
        {},
        undefined,
        () => {},
      ),
    ).rejects.toMatchObject({ code: "worker_conflict" })
  }
})

test("a marketplace response cannot activate a Worker by stripping the API floor", () => {
  const result = parsePluginManifest(JSON.stringify(intake), "author")
  if (!result.ok) throw Error("invalid authoring sample")
  const manifest = { ...result.manifest, compatibility: undefined }
  expect(() => assertPluginCompatible(manifest)).toThrow(
    "Worker installation is disabled",
  )
  expect(parsePluginManifest(JSON.stringify(manifest)).ok).toBe(false)
})

test("validate permits authoring only when explicitly requested", async () => {
  const url = new URL("http://localhost/api/plugins/validate")
  for (const purpose of [undefined, "author"]) {
    const response = await handlePlugins(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({ purpose, manifest: intake }),
      }),
      url,
      {} as Db,
      { id: "u" } as User,
      { emit() {} },
    )
    expect(response?.status).toBe(purpose ? 200 : 400)
    const body = await response?.json()
    if (purpose) expect(body.permissions.join(" ")).toContain("POST /orders")
    else
      expect(
        body.issues.some((i: { path: string }) => i.path === "worker"),
      ).toBe(true)
  }
})

test("restored Worker rows cannot be enabled or replayed to a desktop", async () => {
  const user = { id: "u" } as User
  const row = {
    enabled: true,
    pluginId: intake.id,
    manifest: intake,
  } as unknown as InstalledPlugin
  let inspected = false
  const db = {
    userById: () => user,
    installedPlugins: () => [row],
  } as unknown as Db
  await expect(setPluginEnabled(db, user, row, true)).rejects.toThrow(
    "Worker installation is disabled",
  )
  await expect(retryPluginSetup(db, user, row)).rejects.toThrow(
    "Worker installation is disabled",
  )
  const stored = {
    ...intake,
    get files() {
      inspected = true
      return intake.files
    },
  }
  Object.assign(row, { manifest: stored })
  await reapplyPluginSetup(db, user.id)
  await reapplyPluginConfig(db, user, row)
  expect(inspected).toBe(false)
})

test("author review checks the same Worker manifest and declared file in the frozen snapshot", async () => {
  const { spyOn } = await import("bun:test")
  const docker = await import("./docker")
  const { pluginRevision } = await import("./plugin-revision")
  const path = "/home/agent/plugins-create/order-intake"
  const raw = JSON.stringify(intake)
  let snapshot = raw
  const running = spyOn(docker, "isRunning").mockResolvedValue(true)
  const exec = spyOn(docker, "opencodeExec").mockImplementation(
    async (_, args) => {
      const answer = (stdout: string, code = 0) => ({
        stdout,
        code,
        stderr: "",
      })
      if (args[0] === "realpath") return answer(path)
      if (args[0] === "stat")
        return args.at(-1)?.endsWith("README.md")
          ? answer("", 1)
          : answer(String(raw.length))
      if (args[0] === "cat") return answer(raw)
      if (args[0] === "python3")
        return answer(
          JSON.stringify([
            [
              ["open-bot.plugin.json", sha256(raw)],
              ["worker.ts", "def"],
            ],
            null,
            snapshot,
          ]),
        )
      throw Error("unexpected desktop action")
    },
  )
  try {
    await expect(pluginRevision("u", path)).rejects.toThrow("disabled")
    const source = await pluginRevision("u", path, false, "author")
    expect(source.manifest.worker?.entry).toBe("worker.ts")
    snapshot = `${raw}\n`
    await expect(pluginRevision("u", path, false, "author")).rejects.toThrow(
      "regular checkout files",
    )
    snapshot = JSON.stringify({ ...intake, version: "0.1.1" })
    await expect(pluginRevision("u", path, false, "author")).rejects.toThrow(
      "regular checkout files",
    )
  } finally {
    exec.mockRestore()
    running.mockRestore()
  }
})
