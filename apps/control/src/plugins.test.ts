import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { InstalledPlugin, User } from "@open-bot/db"
import { type Db, emptyAppliedLog, openDatabase } from "@open-bot/db"
import {
  type FetchLike,
  PLUGIN_API_VERSION,
  type PluginManifest,
  type PluginPersona,
  validatePluginManifest,
  sha256Hex,
} from "@open-bot/plugin-kit"
import * as dockerModule from "./docker"
import { httpErrorResponse, RetryableError } from "./http-error"
import {
  applyPersonaScope,
  listPersonas,
  personaSystemLine,
  resolvePersona,
} from "./personas"
import * as pluginArtifactModule from "./plugin-artifact"
import * as pluginLocal from "./plugin-local"
import * as pluginPages from "./plugin-pages"
import {
  ensureGuardCron,
  handlePlugins,
  marketSearchParams,
  reviewNotPassedAnswer,
  vendoredRequestTimeoutMs,
} from "./plugins"
import {
  applyPluginInstall,
  applyPluginUninstall,
  reapplyPluginSetup,
  setPluginEnabled,
  withVikingRetries,
} from "./plugins-apply"
import * as vikingSkillsModule from "./viking-skills"

// The install/uninstall skill paths resolve the desktop viking endpoint and
// client; tests below swap in a fake client and a fixed endpoint.
const realCreateVikingSkills = vikingSkillsModule.createVikingSkills
type SkillsClient = ReturnType<typeof realCreateVikingSkills>
let fakeSkills: SkillsClient | null = null

// Router tests run without a desktop: the config file write reports its
// deferral instead of silently skipping.
const syncPluginAuthDown = true
import * as power from "./desktop-wake"

mock.module("./docker", () => ({
  ...dockerModule,
  endpoint: async () => "http://viking.test:1933",
  syncPluginAuth: async () => !syncPluginAuthDown,
}))
mock.module("./viking-skills", () => ({
  ...vikingSkillsModule,
  createVikingSkills: (
    ...args: Parameters<typeof realCreateVikingSkills>
  ): SkillsClient => fakeSkills ?? realCreateVikingSkills(...args),
}))

function fakeVikingSkills(existing: { name: string; description: string }[]) {
  const saves: { name: string; description: string }[] = []
  const client = {
    list: async () => existing.map((s) => ({ ...s })),
    get: async (name: string) => ({
      name,
      description: existing.find((s) => s.name === name)?.description ?? "",
      body: "",
    }),
    save: async (input: { name: string; description: string }) => {
      saves.push({ name: input.name, description: input.description })
      const found = existing.find((s) => s.name === input.name)
      if (found) found.description = input.description
      else existing.push({ name: input.name, description: input.description })
    },
    remove: async (name: string) => {
      const index = existing.findIndex((s) => s.name === name)
      if (index >= 0) existing.splice(index, 1)
    },
  }
  return { client: client as unknown as SkillsClient, saves }
}

const manifest = {
  id: "weather-pro",
  name: "Weather Pro",
  version: "1.0.0",
  description: "Weather lookups.",
  author: "open-bot",
  repo: "shpaw415/open-bot-plugin-weather-pro",
  category: "utilities",
  tags: [],
}

function user(overrides: Partial<User> = {}): User {
  return {
    id: "a",
    email: "a@localhost",
    passwordHash: "hash",
    role: "user",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
    ...overrides,
  }
}

function route(
  path: string,
  method = "GET",
  body?: unknown,
): { req: Request; url: URL } {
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

describe("plugins router", () => {
  let db: Db
  beforeEach(() => {
    db = openDatabase(join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"))
    db.createUser(user())
  })

  test("renderer snapshots follow install revisions and stay private", async () => {
    const entry = {
      id: manifest.id, version: manifest.version, status: "approved" as const, downloads: 0, readme: null,
      manifest: {
        ...manifest, compatibility: { minApiVersion: "1.2.0" },
        files: [
          { name: "view.html", source: "web/view.html", exec: false },
          { name: "a.js", source: "web/a.js", exec: false },
        ],
        chat: { renderers: [{ id: "diagram", languages: ["mermaid"], entry: "web/view.html", scripts: ["web/a.js"] }] },
      },
    }
    const files = [
      { name: "view.html", content: "<b>Draw</b>", exec: false },
      { name: "a.js", content: "// draw", exec: false },
    ]
    const get = (revision: string, agent = false, id = "a", renderer = "diagram") => {
      const {req, url} = route(`/api/plugins/installed/weather-pro/chat-renderers/${renderer}?revision=${revision}`)
      return handlePlugins(req, url, db, user({ id }), hub, undefined, agent)
    }
    await expect(applyPluginInstall(db, user(), entry, { files: [] })).rejects.toThrow(/renderer files/)
    await expect(applyPluginInstall(db, user(), entry, {
      files: [files[0]!, { ...files[1]!, content: "x".repeat(8 * 1024 * 1024) }],
    })).rejects.toThrow(/8 MiB/)
    const row = await applyPluginInstall(db, user(), entry, { files })
    const rev = row.frameRevision!
    const res = await get(rev)
    expect(res?.headers.get("cache-control")).toContain("no-store")
    expect(await res?.json()).toEqual({ html: "<b>Draw</b>", scripts: ["// draw"] })
    expect((await get(rev, true))?.status).toBe(403)
    expect((await get(rev, false, "other"))?.status).toBe(404)
    expect((await get(rev, false, "a", "unknown"))?.status).toBe(404)
    expect((await get(""))?.status).toBe(404)
    files[0]!.content = "second"
    const next = await applyPluginInstall(db, user(), entry, { files })
    expect((await get(rev))?.status).toBe(404)
    expect(await (await get(next.frameRevision!))?.json()).toMatchObject({ html: "second" })
    db.setInstalledPluginEnabled("a", manifest.id, false)
    const disabled = db.installedPlugin("a", manifest.id)!
    expect((await get(disabled.frameRevision!))?.status).toBe(404)
    db.deleteInstalledPlugin("a", manifest.id)
    expect(db.chatRendererFile(row.id, "web/view.html")).toBeUndefined()
  })

  test("validates manifests", async () => {
    const good = route("/api/plugins/validate", "POST", { manifest })
    const goodRes = await handlePlugins(good.req, good.url, db, user(), hub)
    const goodBody = (await goodRes?.json()) as Record<string, unknown>
    expect(goodBody).toMatchObject({ ok: true })
    // A request that asks for no vendored proof is answered without one.
    expect("vendored" in goodBody).toBe(false)

    const bad = route("/api/plugins/validate", "POST", {
      manifest: { ...manifest, version: "nope!" },
    })
    const badRes = await handlePlugins(bad.req, bad.url, db, user(), hub)
    expect(badRes?.status).toBe(400)
    const body = (await badRes?.json()) as { issues: unknown[] }
    expect(body.issues.length).toBeGreaterThan(0)

    // A field the schema does not define is refused by this route too, with
    // the entry it sits in and the nearest known name.
    const stray = route("/api/plugins/validate", "POST", {
      manifest: { ...manifest, tool: [] },
    })
    const strayRes = await handlePlugins(stray.req, stray.url, db, user(), hub)
    expect(strayRes?.status).toBe(400)
    const strayBody = (await strayRes?.json()) as {
      issues: { path: string; message: string }[]
    }
    expect(strayBody.issues[0]).toEqual({
      path: "tool",
      message:
        'unknown field "tool" — the manifest has no field with this name here; did you mean "tools"?',
    })
  })

  test("defaults to manual policy and gates changes to admins", async () => {
    const initial = route("/api/plugins/policy")
    const res = await handlePlugins(initial.req, initial.url, db, user(), hub)
    expect(await res?.json()).toEqual({
      policy: "manual",
      autoUpdate: "off",
      publicOrigin: "",
    })

    const denied = route("/api/plugins/policy", "PUT", { policy: "auto" })
    const deniedRes = await handlePlugins(
      denied.req,
      denied.url,
      db,
      user(),
      hub,
    )
    expect(deniedRes?.status).toBe(403)

    const allowed = route("/api/plugins/policy", "PUT", { policy: "auto" })
    const allowedRes = await handlePlugins(
      allowed.req,
      allowed.url,
      db,
      user({ role: "admin" }),
      hub,
    )
    expect(await allowedRes?.json()).toEqual({
      policy: "auto",
      autoUpdate: "off",
      publicOrigin: "",
    })
    const after = route("/api/plugins/policy")
    const afterRes = await handlePlugins(after.req, after.url, db, user(), hub)
    expect(await afterRes?.json()).toEqual({
      policy: "auto",
      autoUpdate: "off",
      publicOrigin: "",
    })

    const toggle = route("/api/plugins/policy", "PUT", { autoUpdate: "stable" })
    const toggleRes = await handlePlugins(
      toggle.req,
      toggle.url,
      db,
      user({ role: "admin" }),
      hub,
    )
    expect(await toggleRes?.json()).toEqual({
      policy: "auto",
      autoUpdate: "stable",
      publicOrigin: "",
    })
  })

  test("lists installed plugins", async () => {
    const listed = route("/api/plugins/installed")
    const res = await handlePlugins(listed.req, listed.url, db, user(), hub)
    expect(await res?.json()).toMatchObject({ plugins: [], policy: "manual" })
  })

  test("an agent cannot pass secret or arbitrary settings through a 1.13 install",async()=>{
    const phase=spyOn(dockerModule,"desktopPhase").mockResolvedValue("sleeping")
    const wake=spyOn(power,"wakeDesktop").mockResolvedValue(true)
    const loaded=spyOn(pluginLocal,"readLocalPluginManifest").mockResolvedValue({
      path:"/home/agent/plugins/demo",readme:null,
      manifest:{...manifest,compatibility:{minApiVersion:"1.13.0"},configs:[{key:"token",type:"secret",label:"Key",def:""}],configuration:{workflows:[{id:"check",settings:[],vault:[],checks:["stock"]}],
        cases:[{id:"stock",kind:"owner",outcome:"Current stock is visible."}],optionalSettings:["token"],optionalVault:[]}} as PluginManifest,
    })
    try{
      const request=route("/api/plugins/install","POST",{path:"/home/agent/plugins/demo",confirm:true,settings:{token:"fake",rogue:"bad"}})
      const res=await handlePlugins(request.req,request.url,db,user(),hub,undefined,true)
      expect(await res?.json()).toMatchObject({code:"configuration_after_install"})
      expect(db.pluginSettings("a",manifest.id)).toHaveLength(0)
    }finally{loaded.mockRestore();phase.mockRestore();wake.mockRestore()}
  })

  test("local install returns a receipt while files are blocked and later records the real install", async () => {
    const phase = spyOn(dockerModule, "desktopPhase").mockResolvedValue("sleeping")
    const wake = spyOn(power, "wakeDesktop").mockResolvedValue(true)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const loaded = spyOn(
      pluginLocal,
      "readLocalPluginManifest",
    ).mockResolvedValue({
      path: "/home/agent/plugins/demo",
      manifest: manifest as PluginManifest,
      readme: null,
    })
    const files = spyOn(pluginLocal, "readLocalPluginFiles").mockImplementation(
      async () => {
        await gate
        return []
      },
    )
    const guide = spyOn(
      pluginLocal,
      "readLocalPluginConfigGuide",
    ).mockResolvedValue(null)
    const operationId = "local-install-operation"
    const statusPath = `/api/plugins/install-status/${operationId}`
    const status = async () => {
      const request = route(statusPath)
      const response = await handlePlugins(
        request.req,
        request.url,
        db,
        user(),
        hub,
      )
      if (!response) throw new Error("status handler unavailable")
      return await response.json()
    }
    try {
      const request = route("/api/plugins/install", "POST", {
        path: "/home/agent/plugins/demo",
        confirm: true,
        operationId,
      })
      const res = await handlePlugins(request.req, request.url, db, user(), hub)
      expect(res?.status).toBe(202)
      await Bun.sleep(0)
      expect((await status()).operation).toMatchObject({
        state: "running",
        step: "reading_local_files",
      })
      expect(db.installedPlugin("a", manifest.id)).toBeNull()
      release()
      let receipt = await status()
      for (
        let attempt = 0;
        attempt < 100 && receipt.operation.state === "running";
        attempt++
      ) {
        await Bun.sleep(10)
        receipt = await status()
      }
      expect(receipt.operation).toMatchObject({
        state: "completed",
        step: "recording_install",
      })
      expect(receipt.plugin).toMatchObject({
        pluginId: manifest.id,
        version: manifest.version,
        source: "local",
      })
      expect(db.installedPlugin("a", manifest.id)?.localPath).toBe(
        "/home/agent/plugins/demo",
      )
      expect(files).toHaveBeenCalledTimes(1)
      expect(wake).toHaveBeenCalledTimes(1)
      loaded.mockResolvedValueOnce({ path: "/home/agent/plugins/demo", manifest: { ...manifest, id: "changed" } as PluginManifest, readme: null })
      const preview = route(`/api/plugins/installed/${manifest.id}/preview`)
      expect((await handlePlugins(preview.req, preview.url, db, user(), hub))?.status).toBe(409)
      expect(wake).toHaveBeenCalledTimes(2)
    } finally {
      phase.mockRestore()
      wake.mockRestore()
      release()
      loaded.mockRestore()
      files.mockRestore()
      guide.mockRestore()
    }
  })

  test("local install rejects a bad path and a missing local row", async () => {
    const both = route("/api/plugins/install", "POST", {
      pluginId: "weather-pro",
      path: "/plugin/root",
    })
    const bothRes = await handlePlugins(both.req, both.url, db, user(), hub)
    expect(bothRes?.status).toBe(400)
    expect(await bothRes?.json()).toMatchObject({
      error: "pass pluginId or path, not both",
    })

    const neither = route("/api/plugins/install", "POST", {})
    const neitherRes = await handlePlugins(
      neither.req,
      neither.url,
      db,
      user(),
      hub,
    )
    expect(neitherRes?.status).toBe(400)

    const relative = route("/api/plugins/install", "POST", {
      path: "plugin/root",
    })
    const relativeRes = await handlePlugins(
      relative.req,
      relative.url,
      db,
      user(),
      hub,
    )
    expect(relativeRes?.status).toBe(400)
    expect(await relativeRes?.json()).toMatchObject({
      error: "path must be an absolute desktop path",
    })

    const traversal = route("/api/plugins/install", "POST", {
      path: "/plugin/../root",
    })
    const traversalRes = await handlePlugins(
      traversal.req,
      traversal.url,
      db,
      user(),
      hub,
    )
    expect(traversalRes?.status).toBe(400)

    const missing = route("/api/plugins/install", "POST", {
      pluginId: "weather-pro",
      local: true,
      confirm: true,
    })
    const missingRes = await handlePlugins(
      missing.req,
      missing.url,
      db,
      user(),
      hub,
    )
    expect(missingRes?.status).toBe(404)
    expect(await missingRes?.json()).toMatchObject({
      error: "not a local plugin",
    })
  })

  test("install accepts dev tags and prereleases, rejects malformed versions", async () => {
    const bad = route("/api/plugins/install", "POST", {
      pluginId: "weather-pro",
      version: "beta!",
    })
    const badRes = await handlePlugins(bad.req, bad.url, db, user(), hub)
    expect(badRes?.status).toBe(400)
    expect(await badRes?.json()).toMatchObject({
      error: "version must be semver or a dev tag (e.g. beta-1)",
    })

    for (const version of ["beta-1", "staging.2", "1.2.3-beta.1"]) {
      const dev = route("/api/plugins/install", "POST", {
        pluginId: "weather-pro",
        version,
      })
      let err: { status?: number } | null = null
      try {
        await handlePlugins(dev.req, dev.url, db, user(), hub)
      } catch (caught) {
        err = caught as { status?: number }
      }
      expect(err?.status).toBe(503)
    }
  })

  test("an install refused on its review names the status and the next steps (#314)", () => {
    const errored = reviewNotPassedAnswer("totp-vault", "0.3.0", "error")
    expect(errored).toMatchObject({
      code: "security_review_not_passed",
      reviewStatus: "error",
    })
    expect(errored.error).toBe(
      "version 0.3.0 has not passed the marketplace security review (status: error)",
    )
    expect(errored.next[0]).toContain("ob-plugin publish <dir>")
    // Whatever the status, the last step is the command that shows it.
    expect(errored.next.at(-1)).toBe(
      "ob-plugin review totp-vault --version 0.3.0 — the review's status and findings",
    )
    expect(
      reviewNotPassedAnswer("totp-vault", "0.3.0", "concern").next[0],
    ).toContain("publish a new version")
    expect(
      reviewNotPassedAnswer("totp-vault", "0.3.0", "running").next[0],
    ).toContain("install again once it passes")
    // A version with no verdict reads as "none", never as approved or "unreviewed".
    const missing = reviewNotPassedAnswer("totp-vault", "beta-1", null)
    expect(missing).toMatchObject({ reviewStatus: null })
    expect(missing.error).toContain("status: none")
    expect(missing.next).toHaveLength(1)
  })

  test("ensureGuardCron creates and updates one daily job", () => {
    const first = ensureGuardCron(db, user(), manifest)
    const jobs = db.cronJobs("a")
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.name).toBe("plugin:weather-pro:guard")
    expect(jobs[0]?.everySeconds).toBe(86_400)
    expect(jobs[0]?.enabled).toBe(true)
    expect(jobs[0]?.message).toContain("weather-pro")
    expect(jobs[0]?.runKind).toBe("auto")
    expect(jobs[0]?.script).toContain("Built-in")

    const second = ensureGuardCron(db, user(), manifest)
    expect(second).toBe(first)
    expect(db.cronJobs("a")).toHaveLength(1)
  })

  test("guard closes only after the creator chooses and stays quiet next run", async () => {
    const { guardProposal, queueGuardDecision } = await import("./plugin-guard")
    const { settleCronNotices } = await import("./cron")
    const plugins = await import("./plugins")
    db.setMarketplaceKey("a", "obm_owner")
    const job = db.cronJobById(ensureGuardCron(db, user(), manifest), "a")!
    const issue = { id: crypto.randomUUID(), hits: 2, kind: "bug", title: "Crash", detail: "Empty input" }
    let closed = false
    const market = spyOn(plugins, "marketplace").mockImplementation(async (_, path, init, key) => {
      expect(path).toBe("/api/plugins/weather-pro/issues")
      expect(key).toBe("obm_owner")
      if (!init?.json) return Response.json({ issues: closed ? [] : [issue] })
      expect(init.json).toEqual({ id: issue.id, hits: 2, decision: "Won't fix" })
      closed = true
      return Response.json({ id: issue.id, decision: "Won't fix", status: "wontfix" })
    })
    const model = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            verdict: "fix",
            summary: "Validate empty input",
            solution: "Patch: validate empty input before parsing.",
            steps: ["Guard empty input"],
            files: ["src/index.ts"],
            verification: "bun test",
          }),
        },
      }],
    }))
    const desktop = spyOn(db, "desktop").mockReturnValue({ llmToken: "local" } as NonNullable<ReturnType<Db["desktop"]>>)
    try {
      const proposal = await guardProposal(db, job, "local")
      const q = queueGuardDecision(db, job, "thread", proposal!)!
      expect(q.spec.options).toEqual(["Accept", "Review the plan", "Won't fix"])
      expect(q.spec.guard?.solution).toContain("validate empty input")
      expect(queueGuardDecision(db, job, "thread", proposal!)).toBeUndefined()
      await settleCronNotices(db)
      expect(closed).toBe(false)
      db.answerQuestion(q.id, "a", "Won't fix")
      await settleCronNotices(db)
      expect(db.cronNoticeById(q.runId)?.summary).toContain("validate empty input")
      expect(closed).toBe(true)
      expect(await guardProposal(db, job, "local")).toBeNull()
      expect(model).toHaveBeenCalledTimes(1)
    } finally {
      desktop.mockRestore()
      market.mockRestore()
      model.mockRestore()
    }
  })

  test("a new guard seeds the shared thread sessionId from a sibling guard", () => {
    const first = ensureGuardCron(db, user(), manifest)
    db.setCronSession(first, "s-shared")
    ensureGuardCron(db, user(), { ...manifest, id: "other-pro" })
    const other = db
      .cronJobs("a")
      .find((job) => job.name === "plugin:other-pro:guard")
    expect(other?.sessionId).toBe("s-shared")
  })

  test("stores marketplace API keys in the real generated format", async () => {
    const key = "obm_Mx4Bp9Qw7Tk2Zr8Nv5Lj3Hd6Fg1Sy0C_"

    const bad = route("/api/plugins/marketplace/key", "PUT", { key: "obm_x" })
    const badRes = await handlePlugins(
      bad.req,
      bad.url,
      db,
      user({ role: "admin" }),
      hub,
    )
    expect(badRes?.status).toBe(400)
    expect(await badRes?.json()).toMatchObject({
      error: "that does not look like a marketplace API key",
    })

    const saved = route("/api/plugins/marketplace/key", "PUT", { key })
    const savedRes = await handlePlugins(
      saved.req,
      saved.url,
      db,
      user({ role: "admin" }),
      hub,
    )
    expect(await savedRes?.json()).toMatchObject({
      ok: true,
      hint: key.slice(-4),
    })

    const info = route("/api/plugins/marketplace/key")
    const infoRes = await handlePlugins(
      info.req,
      info.url,
      db,
      user({ role: "admin" }),
      hub,
    )
    expect(await infoRes?.json()).toMatchObject({
      source: "account",
      hint: key.slice(-4),
    })

    const removed = route("/api/plugins/marketplace/key", "DELETE")
    const removedRes = await handlePlugins(
      removed.req,
      removed.url,
      db,
      user({ role: "admin" }),
      hub,
    )
    expect(await removedRes?.json()).toMatchObject({ ok: true })

    const cleared = route("/api/plugins/marketplace/key")
    const clearedRes = await handlePlugins(
      cleared.req,
      cleared.url,
      db,
      user({ role: "admin" }),
      hub,
    )
    expect(await clearedRes?.json()).toMatchObject({ source: "instance" })
  })

  test("unknown plugin routes return null so the server can 404", async () => {
    const missing = route("/api/plugins/nope")
    expect(handlePlugins(missing.req, missing.url, db, user(), hub)).toBeNull()
  })

  test("plugin notices require an installed, enabled, permitted plugin", async () => {
    const emitted: { type: string; properties?: unknown }[] = []
    const localHub = {
      emit: (_id: string, event: { type: string; properties?: unknown }) =>
        emitted.push(event),
    }

    const missing = route("/api/plugins/notice", "POST", {
      pluginId: "weather-pro",
      title: "Hi",
    })
    const missingRes = await handlePlugins(
      missing.req,
      missing.url,
      db,
      user(),
      localHub,
    )
    expect(missingRes?.status).toBe(404)

    const permitted = {
      ...manifest,
      permissions: { notifications: true },
    }
    db.createInstalledPlugin({
      id: "row-1",
      userId: "a",
      pluginId: "weather-pro",
      version: "1.0.0",
      manifest: JSON.stringify(permitted),
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })

    const ok = route("/api/plugins/notice", "POST", {
      pluginId: "weather-pro",
      title: "Backup done",
      body: "3 files copied",
    })
    const okRes = await handlePlugins(ok.req, ok.url, db, user(), localHub)
    expect(await okRes?.json()).toMatchObject({ ok: true })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      type: "plugin.notice",
      properties: { pluginId: "weather-pro", title: "Backup done" },
    })

    db.setInstalledPluginEnabled("a", "weather-pro", false)
    const disabled = route("/api/plugins/notice", "POST", {
      pluginId: "weather-pro",
      title: "Hi",
    })
    const disabledRes = await handlePlugins(
      disabled.req,
      disabled.url,
      db,
      user(),
      localHub,
    )
    expect(disabledRes?.status).toBe(409)
  })

  test("plugin notices reject missing permission, bad input, and flood", async () => {
    db.createInstalledPlugin({
      id: "row-1",
      userId: "a",
      pluginId: "weather-pro",
      version: "1.0.0",
      manifest: JSON.stringify(manifest),
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })

    const denied = route("/api/plugins/notice", "POST", {
      pluginId: "weather-pro",
      title: "Hi",
    })
    const deniedRes = await handlePlugins(
      denied.req,
      denied.url,
      db,
      user(),
      hub,
    )
    expect(deniedRes?.status).toBe(403)

    const tooLong = route("/api/plugins/notice", "POST", {
      pluginId: "weather-pro",
      title: "x".repeat(121),
    })
    const tooLongRes = await handlePlugins(
      tooLong.req,
      tooLong.url,
      db,
      user(),
      hub,
    )
    expect(tooLongRes?.status).toBe(400)

    const update = db.installedPlugin("a", "weather-pro")
    if (update) {
      const withPermission = {
        ...manifest,
        permissions: { notifications: true },
      }
      db.updateInstalledPlugin("a", "weather-pro", {
        version: update.version,
        manifest: JSON.stringify(withPermission),
        readme: null,
      })
    }
    for (let index = 0; index < 30; index++) {
      const flood = route("/api/plugins/notice", "POST", {
        pluginId: "weather-pro",
        title: `note ${index}`,
      })
      const floodRes = await handlePlugins(
        flood.req,
        flood.url,
        db,
        user(),
        hub,
      )
      expect(floodRes?.status).toBe(index < 30 - 1 ? 200 : 429)
    }
  })

  test("settings PUT validates typed configs", async () => {
    const hub = { emit: mock((_userId: string, _event: unknown) => {}) }
    db.createInstalledPlugin({
      id: "row-1",
      userId: "a",
      pluginId: "weather-pro",
      version: "1.0.0",
      manifest: JSON.stringify({
        ...manifest,
        configs: [
          {
            key: "units",
            label: "Units",
            def: "metric",
            type: "enum",
            options: ["metric", "imperial"],
          },
          { key: "alerts", label: "Alerts", def: "false", type: "bool" },
          { key: "token", label: "Token", def: "", type: "secret" },
        ],
      }),
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })

    const badEnum = route(
      "/api/plugins/installed/weather-pro/settings",
      "PUT",
      {
        settings: { units: "kelvin" },
      },
    )
    const badEnumRes = await handlePlugins(
      badEnum.req,
      badEnum.url,
      db,
      user(),
      hub,
    )
    expect(badEnumRes?.status).toBe(400)

    const unknown = route(
      "/api/plugins/installed/weather-pro/settings",
      "PUT",
      {
        settings: { nope: "x" },
      },
    )
    const unknownRes = await handlePlugins(
      unknown.req,
      unknown.url,
      db,
      user(),
      hub,
    )
    expect(unknownRes?.status).toBe(400)

    const good = route("/api/plugins/installed/weather-pro/settings", "PUT", {
      settings: { units: "imperial", alerts: "1", token: "hunter2" },
    })
    const goodRes = await handlePlugins(good.req, good.url, db, user(), hub)
    expect(await goodRes?.json()).toMatchObject({ ok: true })
    expect(hub.emit.mock.calls).toEqual([["a", { type: "plugins.changed" }]])
    const repeat = route("/api/plugins/installed/weather-pro/settings", "PUT", {
      settings: { alerts: true },
    })
    await handlePlugins(repeat.req, repeat.url, db, user(), hub)
    expect(hub.emit).toHaveBeenCalledTimes(1)
    const values = Object.fromEntries(
      db.pluginSettings("a", "weather-pro").map((s) => [s.key, s.value]),
    )
    expect(values).toEqual({
      units: "imperial",
      alerts: "true",
      token: "hunter2",
    })

    const listedSettings = async (agent: boolean) => {
      const { req, url } = route("/api/plugins/installed?preview=1")
      const res = await handlePlugins(req, url, db, user(), hub, undefined, agent)
      const body = (await res?.json()) as {
        plugins: { settings: Record<string, string>; savedSecretKeys?: string[] }[]
      }
      expect(JSON.stringify(body)).not.toContain("hunter2")
      return body.plugins[0]
    }
    expect(await listedSettings(true)).toMatchObject({
      settings: { units: "imperial", alerts: "true" },
      savedSecretKeys: ["token"],
    })
    expect((await listedSettings(false))?.savedSecretKeys).toBeUndefined()

    // `clear` removes saved values outright (ob-plugin settings ID KEY=),
    // including secret-typed ones that the "" keep-rule preserves.
    const clearUnknown = route(
      "/api/plugins/installed/weather-pro/settings",
      "PUT",
      { settings: {}, clear: ["nope"] },
    )
    const clearUnknownRes = await handlePlugins(
      clearUnknown.req,
      clearUnknown.url,
      db,
      user(),
      hub,
    )
    expect(clearUnknownRes?.status).toBe(400)

    const clear = route("/api/plugins/installed/weather-pro/settings", "PUT", {
      settings: {},
      clear: ["token", "alerts"],
    })
    const clearRes = await handlePlugins(clear.req, clear.url, db, user(), hub)
    expect(await clearRes?.json()).toMatchObject({ ok: true })
    const afterClear = Object.fromEntries(
      db.pluginSettings("a", "weather-pro").map((s) => [s.key, s.value]),
    )
    expect(afterClear).toEqual({ units: "imperial" })
    expect(hub.emit.mock.calls).toEqual([
      ["a", { type: "plugins.changed" }],
      ["a", { type: "plugins.changed" }],
    ])

    const listed = route("/api/plugins/installed")
    const listedRes = await handlePlugins(
      listed.req,
      listed.url,
      db,
      user(),
      hub,
    )
    const body = (await listedRes?.json()) as {
      plugins: { settings: Record<string, string> }[]
    }
    expect(body.plugins[0]?.settings).toMatchObject({ units: "imperial" })
    expect((await listedSettings(true))?.savedSecretKeys).toEqual([])
  })

  test("stores, serves, and validates the dashboard layout", async () => {
    const missing = route("/api/plugins/dashboard-layout")
    const missingRes = await handlePlugins(
      missing.req,
      missing.url,
      db,
      user(),
      hub,
    )
    expect(await missingRes?.json()).toEqual({ layout: null })

    const layout = JSON.stringify({
      pages: [
        { items: [{ type: "app", key: "weather-pro:today" }] },
        {
          items: [
            {
              type: "folder",
              id: "misc",
              name: "Misc",
              items: [{ type: "app", key: "weather-pro:hourly" }],
            },
          ],
        },
      ],
    })
    const put = route("/api/plugins/dashboard-layout", "PUT", { layout })
    const putRes = await handlePlugins(put.req, put.url, db, user(), hub)
    expect(await putRes?.json()).toMatchObject({ ok: true })
    const get = route("/api/plugins/dashboard-layout")
    const getRes = await handlePlugins(get.req, get.url, db, user(), hub)
    expect(await getRes?.json()).toEqual({ layout })

    const badKey = route("/api/plugins/dashboard-layout", "PUT", {
      layout: JSON.stringify({
        pages: [{ items: [{ type: "app", key: "WEATHER PRO/today" }] }],
      }),
    })
    expect(
      (await handlePlugins(badKey.req, badKey.url, db, user(), hub))?.status,
    ).toBe(400)

    const duplicate = route("/api/plugins/dashboard-layout", "PUT", {
      layout: JSON.stringify({
        pages: [
          {
            items: [
              { type: "app", key: "weather-pro:today" },
              { type: "app", key: "weather-pro:today" },
            ],
          },
        ],
      }),
    })
    expect(
      (await handlePlugins(duplicate.req, duplicate.url, db, user(), hub))
        ?.status,
    ).toBe(400)

    const oversized = route("/api/plugins/dashboard-layout", "PUT", {
      layout: "x".repeat(20000),
    })
    expect(
      (await handlePlugins(oversized.req, oversized.url, db, user(), hub))
        ?.status,
    ).toBe(400)
  })

  test("vault write path fills vaultCreate slugs and never echoes values", async () => {
    db.createInstalledPlugin({
      id: "row-vault",
      userId: "a",
      pluginId: "weather-pro",
      version: "1.0.0",
      manifest: JSON.stringify({
        ...manifest,
        permissions: { vaultCreate: ["weatherapi"], vaultRead: ["openai"] },
      }),
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })

    const notFound = route("/api/plugins/installed/other/vault", "POST", {
      slug: "weatherapi",
      value: { apiKey: "k" },
    })
    const notFoundRes = await handlePlugins(
      notFound.req,
      notFound.url,
      db,
      user(),
      hub,
      undefined,
      true,
    )
    expect(notFoundRes?.status).toBe(404)

    const notDeclared = route(
      "/api/plugins/installed/weather-pro/vault",
      "POST",
      { slug: "openai", value: { apiKey: "k" } },
    )
    const notDeclaredRes = await handlePlugins(
      notDeclared.req,
      notDeclared.url,
      db,
      user(),
      hub,
      undefined,
      true,
    )
    expect(notDeclaredRes?.status).toBe(400)

    const good = route("/api/plugins/installed/weather-pro/vault", "POST", {
      slug: "weatherapi",
      value: { apiKey: "wx-key-123", accountId: "acct-1" },
    })
    const goodRes = await handlePlugins(
      good.req,
      good.url,
      db,
      user(),
      hub,
      undefined,
      true,
    )
    // No desktop in this test env: the file write defers, the response says so.
    expect(await goodRes?.json()).toEqual({
      ok: true,
      slug: "weatherapi",
      configSync: expect.stringContaining("deferred"),
    })
    const saved = db.getUserKey("a", "weatherapi")
    expect(saved?.apiKey).toBe("wx-key-123")
    expect(saved?.accountId).toBe("acct-1")

    const listed = route("/api/plugins/installed/weather-pro/vault")
    const listedRes = await handlePlugins(
      listed.req,
      listed.url,
      db,
      user(),
      hub,
      undefined,
      true,
    )
    expect(await listedRes?.json()).toEqual({
      slugs: [{ slug: "weatherapi", hasKey: true }],
    })

    // An empty apiKey clears the key.
    const clear = route("/api/plugins/installed/weather-pro/vault", "POST", {
      slug: "weatherapi",
      value: { apiKey: "" },
    })
    const clearRes = await handlePlugins(
      clear.req,
      clear.url,
      db,
      user(),
      hub,
      undefined,
      true,
    )
    expect(await clearRes?.json()).toEqual({
      ok: true,
      slug: "weatherapi",
      configSync: expect.stringContaining("deferred"),
    })
    expect(db.getUserKey("a", "weatherapi")?.apiKey).toBe("")
  })

  test("vault receipts advance the written slot only and stale revisions cannot replace a key", async () => {
    db.createInstalledPlugin({
      id: "row-vault-checked",
      userId: "a",
      pluginId: manifest.id,
      version: manifest.version,
      manifest: JSON.stringify({
        ...manifest,
        compatibility: { minApiVersion: "1.13.0" },
        permissions: { vaultCreate: ["first", "second"] },
        configuration: {
          workflows: [{ id: "forecast", settings: [], vault: ["first"], checks: ["preview"] }],
          cases: [{ id: "preview", kind: "owner", outcome: "The selected city is visible." }],
          optionalSettings: [],
          optionalVault: ["second"],
        },
      }),
      readme: null, enabled: true, applied: "{}", createdAt: 1, updatedAt: 1,
    })
    const request = async (body?: unknown) => {
      const { req, url } = route("/api/plugins/installed/weather-pro/vault", body ? "POST" : "GET", body)
      return (await handlePlugins(req, url, db, user(), hub))!.json()
    }
    const initial = (await request()).slugs
    const save = (apiKey: string) => request({
      slug: "first", revision: initial[0].revision, value: { apiKey },
    })
    const receipt = await save("fixture")
    const latest = (await request()).slugs
    expect(receipt.revision).toBe(latest[0].revision)
    expect(receipt.revision).not.toBe(initial[0].revision)
    expect(latest[1].revision).toBe(initial[1].revision)
    expect(await save("stale")).toMatchObject({ code: "stale_revision" })
    expect(db.getUserKey("a", "first")?.apiKey).toBe("fixture")
    expect(JSON.stringify(receipt)).not.toContain("fixture")
  })

  test("dashboard vault lists declared keys and fills custom read slugs", async () => {
    db.createInstalledPlugin({
      id: "row-vault-ui",
      userId: "a",
      pluginId: "weather-pro",
      version: "1.0.0",
      manifest: JSON.stringify({
        ...manifest,
        permissions: {
          vaultCreate: ["weatherapi"],
          vaultRead: ["openai", "hookdeck"],
        },
      }),
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })

    // The dashboard GET lists the union with status metadata (never secrets).
    const listed = route("/api/plugins/installed/weather-pro/vault")
    const listedRes = await handlePlugins(
      listed.req,
      listed.url,
      db,
      user(),
      hub,
    )
    expect(await listedRes?.json()).toEqual({
      slugs: [
        {
          slug: "weatherapi",
          hasKey: false,
          access: "create",
          shared: false,
          accountId: "",
          baseUrl: "",
        },
        {
          slug: "openai",
          hasKey: false,
          access: "read",
          shared: true,
          accountId: "",
          baseUrl: "",
        },
        {
          slug: "hookdeck",
          hasKey: false,
          access: "read",
          shared: false,
          accountId: "",
          baseUrl: "",
        },
      ],
    })

    // Shared provider slugs stay on the Keys tab (its chat re-push runs there).
    const shared = route("/api/plugins/installed/weather-pro/vault", "POST", {
      slug: "openai",
      value: { apiKey: "k" },
    })
    const sharedRes = await handlePlugins(
      shared.req,
      shared.url,
      db,
      user(),
      hub,
    )
    expect(sharedRes?.status).toBe(400)
    expect(((await sharedRes?.json()) as { error: string }).error).toContain(
      "Keys tab",
    )

    // Custom read slugs are settable from the dashboard.
    const custom = route("/api/plugins/installed/weather-pro/vault", "POST", {
      slug: "hookdeck",
      value: { apiKey: "hd-key-1", baseUrl: "https://hookdeck.example" },
    })
    const customRes = await handlePlugins(
      custom.req,
      custom.url,
      db,
      user(),
      hub,
    )
    expect(await customRes?.json()).toEqual({
      ok: true,
      slug: "hookdeck",
      configSync: expect.stringContaining("deferred"),
    })
    expect(db.getUserKey("a", "hookdeck")?.apiKey).toBe("hd-key-1")
    expect(db.getUserKey("a", "hookdeck")?.baseUrl).toBe(
      "https://hookdeck.example",
    )

    // Unknown slugs stay rejected.
    const unknown = route("/api/plugins/installed/weather-pro/vault", "POST", {
      slug: "other",
      value: { apiKey: "k" },
    })
    expect(
      (await handlePlugins(unknown.req, unknown.url, db, user(), hub))?.status,
    ).toBe(400)
  })

  describe("local plugin persona upgrades", () => {
    const restricted = {
      name: "Forecaster",
      instruction: "Explain the forecast.",
      skills: ["weather"],
      mcp: [],
    }
    const unrestricted = {
      name: "forecaster",
      instruction: "New instructions.",
    }

    function install(
      version: string,
      personas: PluginPersona[],
      id = manifest.id,
      skills?: PluginManifest["skills"],
    ) {
      const result = validatePluginManifest({
        ...manifest,
        id,
        version,
        personas,
        skills,
      })
      if (!result.ok) throw new Error(JSON.stringify(result.issues))
      return applyPluginInstall(
        db,
        user(),
        {
          id,
          version,
          status: "approved",
          manifest: result.manifest,
          readme: null,
          downloads: 0,
        },
        {
          source: "local",
          localPath: `/plugins/${id}`,
          files: [],
          guide: null,
        },
      )
    }

    function onlyPersonaId(row: InstalledPlugin) {
      const [id] = row.applied.personaIds
      if (!id || row.applied.personaIds.length !== 1)
        throw new Error("Expected exactly one installed persona")
      return id
    }

    function roster(id: string) {
      return listPersonas(db, "a").find((persona) => persona.id === id)
    }

    const radar = {
      name: "radar",
      description: "Read the latest radar.",
      body: "# Radar\nCheck for rain.",
    }
    const updated = {
      name: "forecaster",
      instruction: "Check radar before answering.",
      skills: [radar.name],
    }

    function setupSkills() {
      db.ensureDesktop({
        userId: "a",
        llmToken: "tok",
        opencodePassword: "pw",
        vikingKey: "vk",
        selectedProvider: null,
        selectedModel: null,
        thinkingEffort: null,
        lastActiveAt: 1,
      })
      const fake = fakeVikingSkills([])
      fakeSkills = fake.client
      return fake
    }

    test("one local upgrade delivers a new skill and the matching instruction without warnings", async () => {
      const id = onlyPersonaId(await install("1.0.0", [restricted]))
      db.updatePersona(id, "a", { skillsExtra: ["charts"], mcpNone: true })
      const path = "/home/agent/plugins/weather-pro"
      const next = validatePluginManifest({
        ...manifest,
        version: "2.0.0",
        skills: [radar],
        personas: [updated],
      })
      if (!next.ok) throw Error(JSON.stringify(next.issues))
      const { saves } = setupSkills()
      const phase = spyOn(dockerModule, "desktopPhase").mockResolvedValue(
        "running",
      )
      const loaded = spyOn(
        pluginLocal,
        "readLocalPluginManifest",
      ).mockResolvedValue({
        path,
        manifest: next.manifest,
        readme: null,
      })
      const files = spyOn(
        pluginLocal,
        "readLocalPluginFiles",
      ).mockResolvedValue([])
      const guide = spyOn(
        pluginLocal,
        "readLocalPluginConfigGuide",
      ).mockResolvedValue(null)
      const mirror = spyOn(
        dockerModule,
        "writeVikingSkillFile",
      ).mockResolvedValue(true)
      try {
        const operationId = "upgrade-with-persona-478"
        const start = route("/api/plugins/install", "POST", {
          path,
          confirm: true,
          operationId,
        })
        const response = await handlePlugins(
          start.req,
          start.url,
          db,
          user(),
          hub,
        )
        expect(response?.status).toBe(202)
        const get = async (path: string) => {
          const { req, url } = route(path)
          const res = await handlePlugins(req, url, db, user(), hub)
          if (!res?.ok) throw Error("Failed GET " + path)
          return res.json()
        }
        const status = () => get(`/api/plugins/install-status/${operationId}`)
        let receipt = await status()
        for (let i = 0; i < 200 && receipt.operation.state === "running"; i++) {
          await Bun.sleep(10)
          receipt = await status()
        }
        expect(receipt.operation.state).toBe("completed")
        expect(saves).toEqual([
          { name: radar.name, description: radar.description },
        ])
        expect(mirror).toHaveBeenCalledWith(
          "a",
          radar.name,
          expect.stringContaining(radar.body),
        )
        expect(receipt.plugin).toMatchObject({ version: "2.0.0", warnings: [] })
        const listed = await get("/api/plugins/installed?preview=1")
        expect(listed.plugins[0]).toMatchObject({
          pluginId: manifest.id,
          warnings: [],
        })
        expect(db.installedPlugin("a", manifest.id)?.applied.skills).toEqual([
          radar.name,
        ])
        expect(roster(id)).toMatchObject({
          instruction: updated.instruction,
          skills: [radar.name],
          skillsEffective: [radar.name, "charts"],
          mcpNone: true,
        })
        const line = await personaSystemLine(
          db,
          "a",
          resolvePersona(db, "a", id),
        )
        expect(line).toContain(updated.instruction)
        expect(line).toContain('skills="radar charts"')
      } finally {
        fakeSkills = null
        phase.mockRestore()
        loaded.mockRestore()
        files.mockRestore()
        guide.mockRestore()
        mirror.mockRestore()
      }
    })

    test("same-manifest references do not hide real unknown names or failed skill saves", async () => {
      const { client } = setupSkills()
      client.save = async () => {
        throw new Error("quota reached")
      }
      try {
        const row = await install(
          "1.0.0",
          [{ ...updated, skills: ["radar", "missing"] }],
          manifest.id,
          [radar],
        )
        expect(row.applied.skills).toEqual([])
        expect(row.applied.warnings).toEqual([
          'persona "forecaster" allows unknown skill "missing"',
          expect.stringContaining(
            "plugin skill radar could not be synced to OpenViking: quota reached",
          ),
        ])
      } finally {
        fakeSkills = null
      }
    })

    test("user instructions survive upgrades while plugin scopes follow the manifest", async () => {
      const id = onlyPersonaId(await install("1.0.0", [restricted]))
      db.updatePersona(id, "a", { instruction: "My wording." })
      await install("2.0.0", [updated])
      await install("3.0.0", [unrestricted])
      expect(roster(id)).toMatchObject({
        instruction: "My wording.",
        skills: null,
        mcp: null,
      })
    })

    test("missing or ambiguous previous instruction defaults are preserved", async () => {
      const id = onlyPersonaId(await install("1.0.0", [restricted]))
      for (const personas of [[], [restricted, unrestricted]]) {
        db.updateInstalledPlugin("a", manifest.id, {
          version: "1.0.0",
          manifest: JSON.stringify({ ...manifest, personas }),
          readme: null,
        })
        await install("2.0.0", [updated])
        expect(roster(id)).toMatchObject({
          instruction: restricted.instruction,
          skills: updated.skills,
        })
      }
    })

    test("omitted bases restore all on upgrade and stay cleared across disable/enable", async () => {
      const first = await install("1.0.0", [restricted])
      const id = onlyPersonaId(first)
      expect(roster(id)).toMatchObject({
        skillsEffective: ["weather"],
        mcpEffective: [],
      })
      const extras = { skillsExtra: ["charts"], mcpExtra: ["files"] }
      db.updatePersona(id, "a", extras)

      const upgraded = await install("2.0.0", [unrestricted])
      expect(upgraded.applied.personaIds).toEqual([id])
      const expected = {
        ...extras,
        instruction: unrestricted.instruction,
        plugin: { id: manifest.id },
        skills: null,
        skillsEffective: null,
        mcp: null,
        mcpEffective: null,
      }
      expect(roster(id)).toMatchObject(expected)
      const disabled = await setPluginEnabled(db, user(), upgraded, false)
      await setPluginEnabled(db, user(), disabled, true)
      expect(roster(id)).toMatchObject(expected)

      await install("3.0.0", [{ ...restricted, skills: ["climate"] }])
      expect(roster(id)).toMatchObject({
        skills: ["climate"],
        skillsEffective: ["climate", "charts"],
        mcp: [],
        mcpEffective: ["files"],
      })
    })

    test("a bound session clears only persisted persona rules after the upgrade", async () => {
      const first = await install("1.0.0", [restricted])
      const id = onlyPersonaId(first)
      db.setThreadPersona("a", "ses_1", id)
      const apply = () =>
        applyPersonaScope(
          db,
          "a",
          "http://opencode",
          {},
          "ses_1",
          resolvePersona(db, "a", id),
        )
      let permission: unknown = null
      const patches: unknown[] = []
      const request = async (_: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          permission = JSON.parse(String(init.body)).permission
          patches.push(permission)
        }
        return Response.json({ permission })
      }
      const session = spyOn(globalThis, "fetch").mockImplementation(
        request as typeof fetch,
      )
      try {
        await apply()
        expect(permission).toContainEqual({
          permission: "skill",
          pattern: "*",
          action: "deny",
        })
        const old = permission as unknown[]
        await install("2.0.0", [unrestricted])
        await apply()
        expect(permission).toBeNull()
        await apply()
        permission = []
        await apply()
        permission = [
          ...old,
          { permission: "bash", pattern: "*", action: "deny" },
        ]
        await apply()
        permission = undefined
        await apply()
        permission = old
        const sandbox = spyOn(db, "sandboxBySession").mockReturnValue(
          {} as NonNullable<ReturnType<Db["sandboxBySession"]>>,
        )
        try {
          await apply()
        } finally {
          sandbox.mockRestore()
        }
        db.clearThreadPersona("a", "ses_1")
        await apply()
        expect(patches).toEqual([old, null])
      } finally {
        session.mockRestore()
      }
    })

    test("reinstall repairs a stale owned row even with an older same-name persona", async () => {
      const first = await install("2.0.0", [unrestricted])
      const id = onlyPersonaId(first)
      db.updatePersona(id, "a", { skills: ["weather"], mcp: [] })
      db.createPersona({
        ...restricted,
        id: "personal",
        userId: "a",
        createdAt: 1,
        skillsExtra: null,
        mcpExtra: null,
        skillsNone: false,
        mcpNone: false,
      })
      const next = await install("2.0.0", [unrestricted])
      expect(next.applied.personaIds).toEqual([id])
      expect(roster(id)).toMatchObject({
        skillsEffective: null,
        mcpEffective: null,
      })
      expect(roster("personal")).toMatchObject({ skills: ["weather"], mcp: [] })
    })

    test("syncs each base independently while both user blocks stay in force", async () => {
      const first = await install("1.0.0", [restricted])
      const id = onlyPersonaId(first)
      const overrides = {
        skillsNone: true,
        mcpNone: true,
        skillsExtra: ["charts"],
        mcpExtra: ["files"],
      }
      db.updatePersona(id, "a", overrides)
      const blocked = { ...overrides, skillsEffective: [], mcpEffective: [] }
      await install("2.0.0", [{ ...unrestricted, mcp: ["maps"] }])
      expect(roster(id)).toMatchObject({
        ...blocked,
        skills: null,
        mcp: ["maps"],
      })
      await install("3.0.0", [{ ...unrestricted, skills: ["weather"] }])
      expect(roster(id)).toMatchObject({
        ...blocked,
        skills: ["weather"],
        mcp: null,
      })
    })

    test("a matching name alone never grants ownership, even on repeated installs", async () => {
      db.createPersona({
        ...restricted,
        id: "personal",
        userId: "a",
        createdAt: 1,
        skillsExtra: null,
        mcpExtra: null,
        skillsNone: false,
        mcpNone: false,
      })
      const original = db.personas("a")
      await install("1.0.0", [restricted])
      const next = await install("2.0.0", [unrestricted])
      expect(next.applied.personaIds).toEqual([])
      await applyPluginUninstall(db, user(), next)
      expect(db.personas("a")).toEqual(original)
    })

    test("discards legacy claims on another plugin's or Team Pack's persona", async () => {
      const other = await install("1.0.0", [restricted], "other-pro")
      const pack = { ...restricted, name: "Team" }
      const first = await install("1.0.0", [pack])
      const packId = onlyPersonaId(first)
      db.setSetting(`pack_owner:a:${packId}`, "Team Pack")
      db.setInstalledPluginApplied("a", manifest.id, {
        ...first.applied,
        personaIds: [packId, ...other.applied.personaIds],
      })
      const original = db.personas("a")
      const next = await install("2.0.0", [
        unrestricted,
        { ...unrestricted, name: pack.name },
      ])
      expect(next.applied.personaIds).toEqual([])
      expect(db.personas("a")).toEqual(original)
    })

    test("failed recording rolls back both scope changes and new personas", async () => {
      await install("1.0.0", [restricted])
      const original = db.personas("a")
      const record = spyOn(db, "setInstalledPluginApplied").mockImplementation(
        () => {
          throw new Error("recording failed")
        },
      )
      try {
        await expect(
          install("2.0.0", [unrestricted, { ...restricted, name: "New" }]),
        ).rejects.toThrow("recording failed")
      } finally {
        record.mockRestore()
      }
      expect(db.installedPlugin("a", manifest.id)?.version).toBe("1.0.0")
      expect(db.personas("a")).toEqual(original)
    })
  })

  test("install prunes settings the new manifest no longer declares", async () => {
    db.setPluginSetting("a", "weather-pro", "units", "imperial")
    db.setPluginSetting("a", "weather-pro", "legacy", "junk")
    const row = await applyPluginInstall(db, user(), {
      id: "weather-pro",
      version: "1.1.0",
      status: "approved",
      manifest: {
        ...manifest,
        configs: [{ key: "units", label: "Units", def: "metric" }],
      } as unknown as PluginManifest,
      readme: null,
      downloads: 0,
    })
    expect(row.version).toBe("1.1.0")
    const keys = db
      .pluginSettings("a", "weather-pro")
      .map((setting) => setting.key)
      .sort()
    expect(keys).toEqual(["units"])
    // The saved value (not the default) survives the upgrade.
    expect(
      db.pluginSettings("a", "weather-pro").find((s) => s.key === "units")
        ?.value,
    ).toBe("imperial")
  })

  test("reinstall keeps saved settings and request settings win", async () => {
    db.setPluginSetting("a", "weather-pro", "units", "imperial")
    db.setPluginSetting("a", "weather-pro", "token", "hunter2")
    await applyPluginInstall(db, user(), {
      id: "weather-pro",
      version: "1.2.0",
      status: "approved",
      manifest: {
        ...manifest,
        configs: [
          { key: "units", label: "Units", def: "metric" },
          { key: "token", label: "Token", def: "", type: "secret" },
        ],
      } as unknown as PluginManifest,
      readme: null,
      downloads: 0,
    })
    const values = Object.fromEntries(
      db.pluginSettings("a", "weather-pro").map((s) => [s.key, s.value]),
    )
    expect(values).toEqual({ units: "imperial", token: "hunter2" })

    await applyPluginInstall(
      db,
      user(),
      {
        id: "weather-pro",
        version: "1.3.0",
        status: "approved",
        manifest: {
          ...manifest,
          configs: [
            { key: "units", label: "Units", def: "metric" },
            { key: "token", label: "Token", def: "", type: "secret" },
          ],
        } as unknown as PluginManifest,
        readme: null,
        downloads: 0,
      },
      { settings: { units: "kelvin" } },
    ).catch(() => {})
    // kelvin is not a declared enum-less string config value... string type
    // accepts it; the request value must win over the saved one.
    const after = Object.fromEntries(
      db.pluginSettings("a", "weather-pro").map((s) => [s.key, s.value]),
    )
    expect(after.units).toBe("kelvin")
    expect(after.token).toBe("hunter2")
  })

  test("upgrade restarts a page server that was running (sampled before the stop)", async () => {
    const pagesManifest = {
      ...manifest,
      dashboard: { pages: { entry: "server.ts" } },
    } as unknown as PluginManifest
    const runtime = spyOn(pluginPages, "pluginPageRuntime").mockResolvedValue({
      running: true,
      starting: false,
      port: 4740,
      pid: 5,
      desktop: "running",
    })
    const restart = spyOn(
      pluginPages,
      "restartPluginPageServer",
    ).mockResolvedValue(4740)
    try {
      const row = await applyPluginInstall(db, user(), {
        id: "weather-pro",
        version: "2.0.0",
        status: "approved",
        manifest: pagesManifest,
        readme: null,
        downloads: 0,
      })
      expect(restart).toHaveBeenCalledTimes(1)
      expect(row.page).toEqual({ attempted: true, running: true, port: 4740 })

      // A stopped server stays lazy: install never boots it, the first
      // request does.
      runtime.mockResolvedValue({
        running: false,
        starting: false,
        port: null,
        pid: null,
        desktop: "running",
      })
      restart.mockClear()
      const stopped = await applyPluginInstall(db, user(), {
        id: "weather-pro",
        version: "2.0.1",
        status: "approved",
        manifest: pagesManifest,
        readme: null,
        downloads: 0,
      })
      expect(restart).not.toHaveBeenCalled()
      expect(stopped.page).toEqual({
        attempted: false,
        running: false,
        port: null,
      })
    } finally {
      runtime.mockRestore()
      restart.mockRestore()
    }
  })

  test("install and enable start an always-on page server; a lazy one stays lazy", async () => {
    const alwaysManifest = {
      ...manifest,
      dashboard: { pages: { entry: "server.ts", alwaysOn: true } },
    } as unknown as PluginManifest
    // Nothing was running before the install.
    const runtime = spyOn(pluginPages, "pluginPageRuntime").mockResolvedValue({
      running: false,
      starting: false,
      port: null,
      pid: null,
      desktop: "running",
    })
    const restart = spyOn(
      pluginPages,
      "restartPluginPageServer",
    ).mockResolvedValue(4741)
    const launch = spyOn(
      pluginPages,
      "launchPluginPageServer",
    ).mockResolvedValue("starting")
    try {
      const row = await applyPluginInstall(db, user(), {
        id: "weather-pro",
        version: "1.0.0",
        status: "approved",
        manifest: alwaysManifest,
        readme: null,
        downloads: 0,
      })
      expect(restart).toHaveBeenCalledTimes(1)
      expect(row.page).toEqual({ attempted: true, running: true, port: 4741 })
      // The status sampled before the stop was asked about the manifest,
      // so an always-on server is recognized as one.
      expect(runtime.mock.calls[0]?.[2]).toMatchObject({ alwaysOn: true })

      const installed = () =>
        db.installedPlugin("a", "weather-pro") as NonNullable<
          ReturnType<typeof db.installedPlugin>
        >
      await setPluginEnabled(db, user(), installed(), false)
      expect(launch).not.toHaveBeenCalled()
      // Enable brings it up, without waiting for the cold start.
      await setPluginEnabled(db, user(), installed(), true)
      expect(launch).toHaveBeenCalledTimes(1)
      expect(launch.mock.calls[0]?.[1]).toMatchObject({ enabled: true })
    } finally {
      runtime.mockRestore()
      restart.mockRestore()
      launch.mockRestore()
    }
  })

  test("setup retry surfaces failures", async () => {
    db.createInstalledPlugin({
      id: "row-1",
      userId: "a",
      pluginId: "weather-pro",
      version: "1.0.0",
      manifest: JSON.stringify({
        ...manifest,
        setup: { commands: ["echo hello"] },
      }),
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })

    const none = route("/api/plugins/installed/unknown/setup", "POST")
    const noneRes = await handlePlugins(none.req, none.url, db, user(), hub)
    expect(noneRes?.status).toBe(404)

    // No desktop is running in tests, so the docker exec path fails with a
    // surfaced error rather than a silent ok.
    const retry = route("/api/plugins/installed/weather-pro/setup", "POST")
    const retryRes = await handlePlugins(retry.req, retry.url, db, user(), hub)
    expect(retryRes?.status).toBe(502)
    const body = (await retryRes?.json()) as { error?: string }
    expect(body.error).toBeTruthy()
    const phase = spyOn(dockerModule, "desktopPhase").mockResolvedValue("sleeping")
    const wake = spyOn(power, "wakeDesktop").mockResolvedValue(true)
    const run = spyOn(dockerModule, "runPluginInitCommands")
    const done = spyOn(dockerModule, "pluginSetupDone").mockImplementation(async () => {
      db.setInstalledPluginApplied("a", "weather-pro", {
        ...db.installedPlugin("a", "weather-pro")!.applied,
        init: { ranAt: 42, ok: true, output: "boot" },
      })
    })
    try {
      const result = await handlePlugins(retry.req, retry.url, db, user(), hub)
      expect(await result?.json()).toMatchObject({ ok: true, init: { output: "boot" } })
      const stale = await handlePlugins(retry.req, retry.url, db, user(), hub)
      expect(stale?.status).toBe(502)
      expect(run).not.toHaveBeenCalled()
    } finally {
      done.mockRestore()
      run.mockRestore()
      wake.mockRestore()
      phase.mockRestore()
    }
  })
})

describe("plugin boot re-apply", () => {
  let db: Db
  beforeEach(() => {
    db = openDatabase(join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"))
    db.createUser(user())
  })

  function installRow(
    pluginId: string,
    overrides: {
      enabled?: boolean
      setup?: boolean
      files?: boolean
      createdAt?: number
    } = {},
  ) {
    const extra: Record<string, unknown> = {}
    if (overrides.setup) {
      extra.setup = { commands: ["echo hello"] }
    }
    if (overrides.files) {
      extra.files = [{ name: "tool", source: "files/tool" }]
    }
    db.createInstalledPlugin({
      id: `row-${pluginId}`,
      userId: "a",
      pluginId,
      version: "1.0.0",
      manifest: JSON.stringify({ ...manifest, id: pluginId, ...extra }),
      readme: null,
      enabled: overrides.enabled ?? true,
      applied: "{}",
      createdAt: overrides.createdAt ?? 1,
      updatedAt: 1,
      ...(overrides.files
        ? { source: "local", localPath: "/home/agent/plugins" }
        : {}),
    })
  }

  test("continues past a failing plugin and skips disabled ones", async () => {
    installRow("local-pro", { files: true, createdAt: 1 })
    installRow("disabled-pro", { files: true, enabled: false, createdAt: 2 })
    installRow("setup-pro", { setup: true, createdAt: 3 })

    // No desktop runs in tests: the local file read fails with a surfaced
    // 409, and every other step no-ops. The boot loop must still process
    // every enabled plugin instead of stopping at the first failure.
    const errors: string[] = []
    const spy = spyOn(console, "error").mockImplementation((message) => {
      errors.push(String(message))
    })
    try {
      await reapplyPluginSetup(db, "a")
    } finally {
      spy.mockRestore()
    }
    expect(errors).toHaveLength(2)
    expect(errors[0]).toContain("local-pro boot file sync failed")
    // The setup plugin reached its commands and found no desktop (expected in
    // tests); the disabled plugin was never processed.
    expect(errors[1]).toContain("setup-pro boot setup failed")
    expect(errors.join("\n")).not.toContain("disabled-pro")
  })

  test("keeps the recorded init when the desktop is not running", async () => {
    const recorded = {
      ranAt: 42,
      ok: true,
      output: "earlier install run",
    }
    installRow("setup-pro", { setup: true })
    db.setInstalledPluginApplied("a", "setup-pro", {
      ...emptyAppliedLog(),
      init: recorded,
    })

    const spy = spyOn(console, "error").mockImplementation(() => {})
    try {
      await reapplyPluginSetup(db, "a")
    } finally {
      spy.mockRestore()
    }
    const row = db.installedPlugin("a", "setup-pro")
    expect(row?.applied.init).toEqual(recorded)
  })
})

describe("plugin remove/reinstall orphans", () => {
  let db: Db
  beforeEach(() => {
    db = openDatabase(join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"))
    db.createUser(user())
  })

  function installRow(pluginId: string, cron?: { name: string }) {
    db.createInstalledPlugin({
      id: `row-${pluginId}`,
      userId: "a",
      pluginId,
      version: "1.0.0",
      manifest: JSON.stringify({
        ...manifest,
        id: pluginId,
        ...(cron
          ? { cron: [{ ...cron, message: "tick", everySeconds: 60 }] }
          : {}),
      }),
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })
  }

  test("uninstall sweeps orphaned plugin crons (guard cron) and keeps foreign ones", async () => {
    installRow("weather-pro")
    // The publish flow creates this outside apply — not on applied.cronJobIds.
    ensureGuardCron(db, user(), manifest)
    ensureGuardCron(db, user(), { ...manifest, id: "other-pro" })
    expect(db.cronJobs("a")).toHaveLength(2)

    const result = await applyPluginUninstall(db, user(), {
      ...(db.installedPlugin("a", "weather-pro") as NonNullable<
        ReturnType<typeof db.installedPlugin>
      >),
    })

    expect(result).toEqual({ leftoverSkills: [] })
    const names = db.cronJobs("a").map((job) => job.name)
    expect(names).toEqual(["plugin:other-pro:guard"])
  })

  test("install replaces stale plugin crons instead of refusing", async () => {
    const cronManifest = {
      ...manifest,
      cron: [{ name: "tick", message: "tick", everySeconds: 60 }],
    } as unknown as PluginManifest
    const entry = {
      id: "weather-pro",
      version: "1.0.0",
      status: "approved" as const,
      manifest: cronManifest,
      readme: null,
      downloads: 0,
    }
    await applyPluginInstall(db, user(), entry)
    expect(
      db.cronJobs("a").filter((job) => job.name === "plugin:weather-pro:tick"),
    ).toHaveLength(1)

    // Simulate the old leak: the row disappears but the job stays behind.
    db.deleteInstalledPlugin("a", "weather-pro")
    const freshId = db.cronJobs("a")[0]?.id
    const row = await applyPluginInstall(db, user(), entry)

    expect(row.pluginId).toBe("weather-pro")
    const jobs = db
      .cronJobs("a")
      .filter((job) => job.name === "plugin:weather-pro:tick")
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.id).not.toBe(freshId)
    expect(row.applied.cronJobIds).toEqual([jobs[0]?.id])
  })

  test("install upserts over an orphan row instead of failing UNIQUE", async () => {
    const entry = {
      id: "weather-pro",
      version: "2.0.0",
      status: "approved" as const,
      manifest,
      readme: null,
      downloads: 0,
    }
    // A killed install left a stale row behind (remove never saw it).
    installRow("weather-pro")
    expect(db.installedPlugins("a")).toHaveLength(1)

    const row = await applyPluginInstall(db, user(), entry)

    const rows = db.installedPlugins("a")
    expect(rows).toHaveLength(1)
    expect(rows[0]?.version).toBe("2.0.0")
    expect(row.applied.personaIds).toEqual([])
    expect(rows[0]?.id).toBe(row.id)
  })

  test("install creates script/auto cron jobs from the manifest", async () => {
    const scriptManifest = {
      ...manifest,
      cron: [
        {
          name: "watcher",
          message: "Handle what changed",
          script: "echo '[cron-agent] inbox changed'",
          run: "auto",
          everySeconds: 900,
        },
        {
          name: "snapshot",
          script: "df -h",
          run: "script",
          cronExpr: "0 6 * * *",
        },
      ],
    } as unknown as PluginManifest
    const entry = {
      id: "weather-pro",
      version: "1.0.0",
      status: "approved" as const,
      manifest: scriptManifest,
      readme: null,
      downloads: 0,
    }
    await applyPluginInstall(db, user(), entry)
    const jobs = Object.fromEntries(
      db
        .cronJobs("a")
        .filter((job) => job.name.startsWith("plugin:weather-pro:"))
        .map((job) => [job.name, job]),
    )
    expect(jobs["plugin:weather-pro:watcher"]?.runKind).toBe("auto")
    expect(jobs["plugin:weather-pro:watcher"]?.script).toContain("cron-agent")
    expect(jobs["plugin:weather-pro:watcher"]?.message).toBe(
      "Handle what changed",
    )
    expect(jobs["plugin:weather-pro:snapshot"]?.runKind).toBe("script")
    expect(jobs["plugin:weather-pro:snapshot"]?.message).toBe("")
    expect(jobs["plugin:weather-pro:snapshot"]?.script).toBe("df -h")
    expect(jobs["plugin:weather-pro:snapshot"]?.cronExpr).toBe("0 6 * * *")
  })

  test("withVikingRetries backs off transient errors and fails fast otherwise", async () => {
    let calls = 0
    const ok = await withVikingRetries(async () => {
      calls++
      if (calls < 3) throw new Error("lock acquire timed out after 0ms")
      return "ok"
    }, [1, 1])
    expect(ok).toBe("ok")
    expect(calls).toBe(3)

    calls = 0
    let caught = ""
    await withVikingRetries(async () => {
      calls++
      throw new Error("a skill named x is a built-in")
    }, [1, 1]).catch((error: unknown) => {
      caught = error instanceof Error ? error.message : ""
    })
    expect(caught).toBe("a skill named x is a built-in")
    expect(calls).toBe(1)

    calls = 0
    await withVikingRetries(async () => {
      calls++
      throw new Error("lock acquire timed out after 0ms")
    }, [1, 1]).catch(() => {})
    expect(calls).toBe(3)
  })

  test("upgrade that drops a cron entry deletes the previously-owned job", async () => {
    const v1 = {
      ...manifest,
      cron: [{ name: "tick", message: "tick", everySeconds: 60 }],
    } as unknown as PluginManifest
    const v1entry = {
      id: "weather-pro",
      version: "1.0.0",
      status: "approved" as const,
      manifest: v1,
      readme: null,
      downloads: 0,
    }
    await applyPluginInstall(db, user(), v1entry)
    expect(db.cronJobs("a")).toHaveLength(1)

    // v2 drops the cron — the job must not survive the upgrade orphaned.
    const v2entry = { ...v1entry, version: "2.0.0", manifest }
    const row = await applyPluginInstall(db, user(), v2entry)

    expect(db.cronJobs("a")).toHaveLength(0)
    expect(row.applied.cronJobIds).toEqual([])
  })

  test("install adopts a skill left behind by an aborted install", async () => {
    db.ensureDesktop({
      userId: "a",
      llmToken: "tok",
      opencodePassword: "pw",
      vikingKey: "vk",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const skillManifest = {
      ...manifest,
      skills: [
        {
          name: "weather-pro",
          description: "Weather lookups helper.",
          body: "# weather-pro\nLook up weather.",
        },
      ],
    } as unknown as PluginManifest
    const entry = {
      id: "weather-pro",
      version: "1.0.0",
      status: "approved" as const,
      manifest: skillManifest,
      readme: null,
      downloads: 0,
    }
    // An install that died after the skill save but before the row landed
    // leaves the skill with exactly the declared description.
    const { client, saves } = fakeVikingSkills([
      { name: "weather-pro", description: "Weather lookups helper." },
    ])
    fakeSkills = client
    try {
      const row = await applyPluginInstall(db, user(), entry)
      expect(row.applied.skills).toEqual(["weather-pro"])
      expect(saves.map((s) => s.name)).toEqual(["weather-pro"])
    } finally {
      fakeSkills = null
    }
  })

  test("install adopts an orphan skill with a different description when no other plugin claims the name", async () => {
    db.ensureDesktop({
      userId: "a",
      llmToken: "tok",
      opencodePassword: "pw",
      vikingKey: "vk",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const skillManifest = {
      ...manifest,
      skills: [
        {
          name: "weather-pro",
          description: "Weather lookups helper.",
          body: "# weather-pro\nLook up weather.",
        },
      ],
    } as unknown as PluginManifest
    const entry = {
      id: "weather-pro",
      version: "1.0.0",
      status: "approved" as const,
      manifest: skillManifest,
      readme: null,
      downloads: 0,
    }
    // A hand-installed workaround skill with stale wording must not block
    // the install forever — adoption re-owns it (uninstall reclaims it).
    const { client, saves } = fakeVikingSkills([
      { name: "weather-pro", description: "Old hand-written wording." },
    ])
    fakeSkills = client
    try {
      const row = await applyPluginInstall(db, user(), entry)
      expect(row.applied.skills).toEqual(["weather-pro"])
      expect(saves.map((s) => s.name)).toEqual(["weather-pro"])
    } finally {
      fakeSkills = null
    }
  })

  test("install still refuses a skill owned by another installed plugin", async () => {
    db.ensureDesktop({
      userId: "a",
      llmToken: "tok",
      opencodePassword: "pw",
      vikingKey: "vk",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const skillManifest = {
      ...manifest,
      skills: [
        {
          name: "weather-pro",
          description: "Weather lookups helper.",
          body: "# weather-pro\nLook up weather.",
        },
      ],
    } as unknown as PluginManifest
    const entry = {
      id: "weather-pro",
      version: "1.0.0",
      status: "approved" as const,
      manifest: skillManifest,
      readme: null,
      downloads: 0,
    }
    // Another installed plugin already declares this skill name.
    const rival = {
      ...manifest,
      skills: [
        {
          name: "weather-pro",
          description: "The rival plugin's own skill.",
          body: "# rival\nMine.",
        },
      ],
    } as unknown as PluginManifest
    db.createInstalledPlugin({
      id: "rival-row",
      userId: "a",
      pluginId: "rival-pro",
      version: "1.0.0",
      manifest: JSON.stringify(rival),
      readme: null,
      enabled: true,
      source: "marketplace",
      localPath: null,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })
    const { client } = fakeVikingSkills([
      { name: "weather-pro", description: "The rival plugin's own skill." },
    ])
    fakeSkills = client
    try {
      await expect(applyPluginInstall(db, user(), entry)).rejects.toThrow(
        /already owned by the installed plugin rival-pro/,
      )
    } finally {
      fakeSkills = null
    }
  })

  const skillEntry = (version = "1.0.0") => ({
    id: "weather-pro",
    version,
    status: "approved" as const,
    manifest: {
      ...manifest,
      skills: [
        {
          name: "weather-pro",
          description: "Weather lookups helper.",
          body: "# weather-pro\nLook up weather.",
        },
      ],
    } as unknown as PluginManifest,
    readme: null,
    downloads: 0,
  })

  test("incompatible marketplace and local installs stop before the first apply phase", async () => {
    const [major, minor, patch] = PLUGIN_API_VERSION.split(".")
    const next = `${major}.${minor}.${Number(patch) + 1}`
    for (const source of ["marketplace", "local"] as const) {
      const entry = skillEntry()
      entry.manifest.compatibility = { minApiVersion: next }
      const phases: string[] = []
      await expect(
        applyPluginInstall(db, user(), entry, {
          source,
          localPath: "/home/agent/plugins-create/weather-pro",
          progress: (phase) => phases.push(phase),
        }),
      ).rejects.toThrow(
        `${next} or newer; this host supports ${PLUGIN_API_VERSION}`,
      )
      expect(phases).toEqual([])
      expect(db.installedPlugins("a")).toHaveLength(0)
    }
  })

  test("install survives an upstream skill-sync failure with a warning and still applies the rest", async () => {
    db.ensureDesktop({
      userId: "a",
      llmToken: "tok",
      opencodePassword: "pw",
      vikingKey: "vk",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const { client, saves } = fakeVikingSkills([])
    client.save = async () => {
      throw new Error(
        "Cloudflare api.cloudflare.com chat/completions 401 Authentication error",
      )
    }
    fakeSkills = client
    try {
      const row = await applyPluginInstall(db, user(), skillEntry())
      // The install completes; only the skill sync is named as unfinished.
      expect(db.installedPlugin("a", manifest.id)).not.toBeNull()
      expect(row.applied.skills).toEqual([])
      expect(row.applied.warnings?.[0]).toMatch(
        /could not be synced to OpenViking.*401 Authentication error/,
      )
      expect(saves).toEqual([])
    } finally {
      fakeSkills = null
    }
  })

  test("an upgrade keeps ownership of a previously-owned skill whose sync fails", async () => {
    db.ensureDesktop({
      userId: "a",
      llmToken: "tok",
      opencodePassword: "pw",
      vikingKey: "vk",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const working = fakeVikingSkills([])
    fakeSkills = working.client
    try {
      const fresh = await applyPluginInstall(db, user(), skillEntry())
      expect(fresh.applied.skills).toEqual(["weather-pro"])

      const failing = fakeVikingSkills([
        { name: "weather-pro", description: "Weather lookups helper." },
      ])
      failing.client.save = async () => {
        throw new Error("OpenViking upstream 401 Authentication error")
      }
      fakeSkills = failing.client
      const upgraded = await applyPluginInstall(db, user(), skillEntry("1.1.0"))
      // The stale body stays linked to the plugin so uninstall reclaims it.
      expect(upgraded.applied.skills).toEqual(["weather-pro"])
      expect(upgraded.version).toBe("1.1.0")
      expect(upgraded.applied.warnings?.[0]).toMatch(/could not be synced/)
    } finally {
      fakeSkills = null
    }
  })

  test("an unreadable catalog skips skills other plugins declare instead of overwriting them", async () => {
    db.ensureDesktop({
      userId: "a",
      llmToken: "tok",
      opencodePassword: "pw",
      vikingKey: "vk",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const rival = {
      ...manifest,
      skills: [
        {
          name: "weather-pro",
          description: "The rival plugin's own skill.",
          body: "# rival\nMine.",
        },
      ],
    } as unknown as PluginManifest
    db.createInstalledPlugin({
      id: "rival-row",
      userId: "a",
      pluginId: "rival-pro",
      version: "1.0.0",
      manifest: JSON.stringify(rival),
      readme: null,
      enabled: true,
      source: "marketplace",
      localPath: null,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })
    const { client, saves } = fakeVikingSkills([
      { name: "weather-pro", description: "The rival plugin's own skill." },
    ])
    client.list = async () => {
      throw new Error("OpenViking upstream 401 Authentication error")
    }
    fakeSkills = client
    try {
      const row = await applyPluginInstall(db, user(), skillEntry())
      expect(row.applied.skills).toEqual([])
      expect(saves).toEqual([])
      expect(row.applied.warnings?.join(" ")).toMatch(
        /catalog was unreadable.*was skipped/,
      )
    } finally {
      fakeSkills = null
    }
  })
})

describe("plugin config guide", () => {
  let db: Db
  beforeEach(() => {
    db = openDatabase(join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"))
    db.createUser(user())
  })

  const GUIDE = "# weather-pro\n\nAsk the user for the API key, then verify.\n"

  // Builds a real release tarball (single root dir) like a GitHub release.
  function tarballWith(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "ob-guide-tar-"))
    const root = join(dir, "weather-pro-1.0.0")
    mkdirSync(root, { recursive: true })
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(root, name), content)
    }
    const out = join(dir, "release.tgz")
    Bun.spawnSync(["tar", "-czf", out, "-C", dir, "weather-pro-1.0.0"])
    return out
  }

  function entry(overrides: Record<string, unknown> = {}) {
    return {
      id: "weather-pro",
      version: "1.0.0",
      status: "approved" as const,
      manifest: { ...manifest } as unknown as PluginManifest,
      readme: null,
      downloads: 0,
      ...overrides,
    }
  }

  function createRow(applied: Record<string, unknown> = {}) {
    db.createInstalledPlugin({
      id: "row-guide",
      userId: "a",
      pluginId: "weather-pro",
      version: "1.0.0",
      manifest: JSON.stringify(manifest),
      readme: null,
      enabled: true,
      applied: JSON.stringify(applied),
      createdAt: 1,
      updatedAt: 1,
    })
  }

  test("marketplace install extracts CONFIG.md and syncs it to the desktop", async () => {
    const artifactSpy = spyOn(
      pluginArtifactModule,
      "fetchPluginArtifact",
    ).mockResolvedValue({
      tarballPath: tarballWith({ "CONFIG.md": GUIDE }),
      sha256: "x",
    })
    const guideCalls: (string | null)[] = []
    const guideSpy = spyOn(
      dockerModule,
      "syncPluginConfigGuide",
    ).mockImplementation(async (_userId, _pluginId, data) => {
      guideCalls.push(data)
      return true
    })
    try {
      const row = await applyPluginInstall(db, user(), entry())
      expect(artifactSpy).toHaveBeenCalled()
      expect(guideCalls).toEqual([GUIDE])
      expect(row.applied.configGuide).toBe(true)
    } finally {
      artifactSpy.mockRestore()
      guideSpy.mockRestore()
    }
  })

  test("a release without CONFIG.md installs normally", async () => {
    spyOn(pluginArtifactModule, "fetchPluginArtifact").mockResolvedValue({
      tarballPath: tarballWith({ "README.md": "docs" }),
      sha256: "x",
    })
    const guideCalls: (string | null)[] = []
    const guideSpy = spyOn(
      dockerModule,
      "syncPluginConfigGuide",
    ).mockImplementation(async (_userId, _pluginId, data) => {
      guideCalls.push(data)
      return true
    })
    try {
      const row = await applyPluginInstall(db, user(), entry())
      expect(guideCalls).toEqual([])
      expect(row.applied.configGuide).toBeUndefined()
    } finally {
      guideSpy.mockRestore()
    }
  })

  test("local install keeps going when the checkout has no readable guide", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {})
    try {
      const row = await applyPluginInstall(db, user(), entry(), {
        source: "local",
        localPath: "/home/agent/plugins-create/weather-pro",
        files: [],
      })
      expect(row.pluginId).toBe("weather-pro")
      expect(row.applied.configGuide).toBeUndefined()
    } finally {
      errorSpy.mockRestore()
    }
  })

  test("uninstall removes the guide", async () => {
    createRow({ configGuide: true })
    const guideCalls: (string | null)[] = []
    const guideSpy = spyOn(
      dockerModule,
      "syncPluginConfigGuide",
    ).mockImplementation(async (_userId, _pluginId, data) => {
      guideCalls.push(data)
      return true
    })
    try {
      await applyPluginUninstall(db, user(), {
        ...(db.installedPlugin("a", "weather-pro") as NonNullable<
          ReturnType<typeof db.installedPlugin>
        >),
      })
      // revertApplied removes the recorded guide and the uninstall sweep
      // removes it unconditionally (covers rows without the marker).
      expect(guideCalls).toEqual([null, null])
    } finally {
      guideSpy.mockRestore()
    }
  })

  test("local guide reader reads the checkout CONFIG.md", async () => {
    const execSpy = spyOn(dockerModule, "opencodeExec").mockImplementation(
      async (_userId, args) => {
        const [cmd, ...rest] = args
        const target = rest[rest.length - 1]
        if (cmd === "realpath") {
          if (target === "/plugin" || target === "/plugin/CONFIG.md") {
            return { code: 0, stdout: `${target}\n`, stderr: "" }
          }
          return { code: 1, stdout: "", stderr: "No such file or directory" }
        }
        const content = target === "/plugin/CONFIG.md" ? GUIDE : undefined
        if (content === undefined) {
          return { code: 1, stdout: "", stderr: "No such file or directory" }
        }
        if (cmd === "stat") {
          return {
            code: 0,
            stdout: `${Buffer.byteLength(content)}\n`,
            stderr: "",
          }
        }
        if (cmd === "cat") return { code: 0, stdout: content, stderr: "" }
        return { code: 0, stdout: "", stderr: "" }
      },
    )
    const { readLocalPluginConfigGuide } = await import("./plugin-local")
    try {
      expect(await readLocalPluginConfigGuide("a", "/plugin")).toBe(GUIDE)
    } finally {
      execSpy.mockRestore()
    }
  })

  test("local guide reader returns null when the checkout has no CONFIG.md", async () => {
    const execSpy = spyOn(dockerModule, "opencodeExec").mockImplementation(
      async (_userId, args) => {
        const [cmd, ...rest] = args
        const target = rest[rest.length - 1]
        if (cmd === "realpath" && target === "/plugin") {
          return { code: 0, stdout: `${target}\n`, stderr: "" }
        }
        return { code: 1, stdout: "", stderr: "No such file or directory" }
      },
    )
    const { readLocalPluginConfigGuide } = await import("./plugin-local")
    try {
      expect(await readLocalPluginConfigGuide("a", "/plugin")).toBeNull()
    } finally {
      execSpy.mockRestore()
    }
  })

  test("disable removes the guide and enable restores it", async () => {
    createRow({ configGuide: true })
    const artifactSpy = spyOn(
      pluginArtifactModule,
      "fetchPluginArtifact",
    ).mockResolvedValue({
      tarballPath: tarballWith({ "CONFIG.md": GUIDE }),
      sha256: "x",
    })
    const guideCalls: (string | null)[] = []
    const guideSpy = spyOn(
      dockerModule,
      "syncPluginConfigGuide",
    ).mockImplementation(async (_userId, _pluginId, data) => {
      guideCalls.push(data)
      return true
    })
    try {
      const row = db.installedPlugin("a", "weather-pro") as NonNullable<
        ReturnType<typeof db.installedPlugin>
      >
      await setPluginEnabled(db, user(), row, false)
      expect(guideCalls).toEqual([null])

      guideCalls.length = 0
      await setPluginEnabled(
        db,
        user(),
        db.installedPlugin("a", "weather-pro") as NonNullable<
          ReturnType<typeof db.installedPlugin>
        >,
        true,
      )
      expect(guideCalls).toEqual([GUIDE])
    } finally {
      artifactSpy.mockRestore()
      guideSpy.mockRestore()
    }
  })

  test("enable without a recorded guide does not touch the desktop file", async () => {
    createRow({})
    const guideSpy = spyOn(
      dockerModule,
      "syncPluginConfigGuide",
    ).mockImplementation(async () => true)
    try {
      await setPluginEnabled(
        db,
        user(),
        db.installedPlugin("a", "weather-pro") as NonNullable<
          ReturnType<typeof db.installedPlugin>
        >,
        true,
      )
      expect(guideSpy).not.toHaveBeenCalled()
    } finally {
      guideSpy.mockRestore()
    }
  })

  test("boot re-sync restores the guide only for installs that recorded one", async () => {
    createRow({ configGuide: true })
    // A second enabled plugin with no recorded guide.
    db.createInstalledPlugin({
      id: "row-plain",
      userId: "a",
      pluginId: "plain-pro",
      version: "1.0.0",
      manifest: JSON.stringify({ ...manifest, id: "plain-pro" }),
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 2,
      updatedAt: 2,
    })
    const artifactSpy = spyOn(
      pluginArtifactModule,
      "fetchPluginArtifact",
    ).mockResolvedValue({
      tarballPath: tarballWith({ "CONFIG.md": GUIDE }),
      sha256: "x",
    })
    const guideCalls: [string, string | null][] = []
    const guideSpy = spyOn(
      dockerModule,
      "syncPluginConfigGuide",
    ).mockImplementation(async (_userId, pluginId, data) => {
      guideCalls.push([pluginId, data])
      return true
    })
    try {
      await reapplyPluginSetup(db, "a")
      expect(guideCalls).toEqual([["weather-pro", GUIDE]])
    } finally {
      artifactSpy.mockRestore()
      guideSpy.mockRestore()
    }
  })
})

describe("page server routes", () => {
  let db: Db
  beforeEach(() => {
    db = openDatabase(join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"))
    db.createUser(user())
  })

  function pageRow(
    pluginId: string,
    overrides: { enabled?: boolean; pages?: boolean } = {},
  ) {
    const extra: Record<string, unknown> = {}
    if (overrides.pages ?? true) {
      extra.files = [{ name: "server.ts", source: "server/server.ts" }]
      extra.dashboard = { pages: { entry: "server.ts" } }
    }
    db.createInstalledPlugin({
      id: `row-${pluginId}`,
      userId: "a",
      pluginId,
      version: "1.0.0",
      manifest: JSON.stringify({ ...manifest, id: pluginId, ...extra }),
      readme: null,
      enabled: overrides.enabled ?? true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })
  }

  test("page status: 404 unknown, 400 without pages, status otherwise", async () => {
    const missing = route("/api/plugins/installed/unknown/page", "GET")
    expect(
      (await handlePlugins(missing.req, missing.url, db, user(), hub))?.status,
    ).toBe(404)

    pageRow("plain-pro", { pages: false })
    const noPages = route("/api/plugins/installed/plain-pro/page", "GET")
    expect(
      (await handlePlugins(noPages.req, noPages.url, db, user(), hub))?.status,
    ).toBe(400)

    pageRow("page-pro")
    const ok = route("/api/plugins/installed/page-pro/page", "GET")
    const okRes = await handlePlugins(ok.req, ok.url, db, user(), hub)
    expect(okRes?.status).toBe(200)
    // No desktop runs in tests: reads fail gracefully to a down server.
    const okBody = (await okRes?.json()) as Record<string, unknown>
    expect(okBody).toMatchObject({
      pluginId: "page-pro",
      enabled: true,
      running: false,
      starting: false,
      port: null,
      pid: null,
    })
    expect(okBody.alwaysOn).toBe(false)

    // An always-on server says so, and what happens to it while the
    // desktop is down.
    db.createInstalledPlugin({
      id: "row-portal-pro",
      userId: "a",
      pluginId: "portal-pro",
      version: "1.0.0",
      manifest: JSON.stringify({
        ...manifest,
        id: "portal-pro",
        files: [{ name: "server.ts", source: "server/server.ts" }],
        dashboard: { pages: { entry: "server.ts", alwaysOn: true } },
      }),
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })
    const always = route("/api/plugins/installed/portal-pro/page", "GET")
    const alwaysRes = await handlePlugins(
      always.req,
      always.url,
      db,
      user(),
      hub,
    )
    const alwaysBody = (await alwaysRes?.json()) as Record<string, unknown>
    expect(alwaysBody.alwaysOn).toBe(true)
    expect(String(alwaysBody.note)).toContain("always-on")

    // The agent token principal is allowed on this route too.
    const agentRes = await handlePlugins(
      ok.req,
      ok.url,
      db,
      user(),
      hub,
      undefined,
      true,
    )
    expect(agentRes?.status).toBe(200)
  })

  test("page restart: 404 unknown, 400 without pages or disabled, restarts otherwise", async () => {
    const missing = route("/api/plugins/installed/unknown/page/restart", "POST")
    expect(
      (await handlePlugins(missing.req, missing.url, db, user(), hub))?.status,
    ).toBe(404)

    pageRow("plain-pro", { pages: false })
    const noPages = route(
      "/api/plugins/installed/plain-pro/page/restart",
      "POST",
    )
    expect(
      (await handlePlugins(noPages.req, noPages.url, db, user(), hub))?.status,
    ).toBe(400)

    pageRow("paused-pro", { enabled: false })
    const disabled = route(
      "/api/plugins/installed/paused-pro/page/restart",
      "POST",
    )
    expect(
      (await handlePlugins(disabled.req, disabled.url, db, user(), hub))
        ?.status,
    ).toBe(400)

    pageRow("page-pro")
    const spy = spyOn(pluginPages, "restartPluginPageServer").mockResolvedValue(
      4742,
    )
    try {
      const restart = route(
        "/api/plugins/installed/page-pro/page/restart",
        "POST",
      )
      const res = await handlePlugins(restart.req, restart.url, db, user(), hub)
      expect(res?.status).toBe(200)
      expect(await res?.json()).toEqual({
        ok: true,
        port: 4742,
        source: "marketplace",
      })
      expect(spy).toHaveBeenCalledWith("a", expect.anything(), hub)
    } finally {
      spy.mockRestore()
    }
  })

  test("page owner-token: agent-only, 404/400 guards, 409 when down, token when up (#119)", async () => {
    pageRow("plain-pro", { pages: false })
    pageRow("page-pro")
    const missing = route(
      "/api/plugins/installed/unknown/page/owner-token",
      "GET",
    )
    expect(
      (await handlePlugins(missing.req, missing.url, db, user(), hub))?.status,
    ).toBe(404)
    const noPages = route(
      "/api/plugins/installed/plain-pro/page/owner-token",
      "GET",
    )
    expect(
      (await handlePlugins(noPages.req, noPages.url, db, user(), hub))?.status,
    ).toBe(400)

    const down = spyOn(pluginPages, "pluginPageOwnerToken").mockResolvedValue(
      null,
    )
    try {
      const res = await handlePlugins(
        route("/api/plugins/installed/page-pro/page/owner-token", "GET").req,
        route("/api/plugins/installed/page-pro/page/owner-token", "GET").url,
        db,
        user(),
        hub,
        undefined,
        true,
      )
      expect(res?.status).toBe(409)
    } finally {
      down.mockRestore()
    }

    const up = spyOn(pluginPages, "pluginPageOwnerToken").mockResolvedValue({
      port: 4742,
      ownerToken: "a".repeat(64),
    })
    try {
      const req = route(
        "/api/plugins/installed/page-pro/page/owner-token",
        "GET",
      )
      // The agent (LLM-token) principal may read it — that is the point.
      const res = await handlePlugins(
        req.req,
        req.url,
        db,
        user(),
        hub,
        undefined,
        true,
      )
      expect(res?.status).toBe(200)
      expect(await res?.json()).toMatchObject({
        pluginId: "page-pro",
        port: 4742,
        ownerToken: "a".repeat(64),
        header: "x-open-bot-owner-token",
      })
      // A browser session must not exfiltrate it: session principal 403s.
      const sessionRes = await handlePlugins(req.req, req.url, db, user(), hub)
      expect(sessionRes?.status).toBe(403)
    } finally {
      up.mockRestore()
    }
  })
})

describe("webhook endpoint routes", () => {
  let db: Db
  beforeEach(() => {
    db = openDatabase(join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"))
    db.createUser(user())
    delete process.env.OPEN_BOT_PUBLIC_URL
  })

  function webhookRow(pluginId: string, opts: { public?: boolean } = {}) {
    db.createInstalledPlugin({
      id: `row-${pluginId}`,
      userId: "a",
      pluginId,
      version: "1.0.0",
      manifest: JSON.stringify({
        ...manifest,
        id: pluginId,
        files: [{ name: "server.ts", source: "server/server.ts" }],
        dashboard: {
          pages: {
            entry: "server.ts",
            ...(opts.public === false ? {} : { public: true }),
          },
        },
      }),
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
    })
  }

  test("GET: agent sees the raw secret and publicUrl, the browser never does", async () => {
    webhookRow("hook-pro")
    db.setInstalledPluginWebhookToken("a", "hook-pro", "s3cret")
    process.env.OPEN_BOT_PUBLIC_URL = "https://open.test/"

    const get = route("/api/plugins/installed/hook-pro/webhook", "GET")
    const agentRes = await handlePlugins(
      get.req,
      get.url,
      db,
      user(),
      hub,
      undefined,
      true,
    )
    expect(agentRes?.status).toBe(200)
    expect(await agentRes?.json()).toEqual({
      enabled: true,
      secured: true,
      path: "/hooks/a/hook-pro/",
      secret: "s3cret",
      publicUrl: "https://open.test/hooks/a/hook-pro/",
    })

    const browserRes = await handlePlugins(get.req, get.url, db, user(), hub)
    expect(browserRes?.status).toBe(200)
    expect(await browserRes?.json()).toEqual({
      enabled: true,
      secured: true,
      path: "/hooks/a/hook-pro/",
    })

    // No secret, no public origin: sparse agent response.
    webhookRow("open-pro")
    db.setInstalledPluginWebhookToken("a", "open-pro", null)
    delete process.env.OPEN_BOT_PUBLIC_URL
    const bare = route("/api/plugins/installed/open-pro/webhook", "GET")
    expect(
      await (
        await handlePlugins(
          bare.req,
          bare.url,
          db,
          user(),
          hub,
          undefined,
          true,
        )
      )?.json(),
    ).toEqual({
      enabled: true,
      secured: false,
      path: "/hooks/a/open-pro/",
      secret: null,
    })
  })

  test("POST: agent sets, replaces, and clears the secret; bad bodies rejected", async () => {
    webhookRow("hook-pro")
    const post = (secret: unknown) =>
      route("/api/plugins/installed/hook-pro/webhook", "POST", { secret })
    const call = (secret: unknown, agent = true) =>
      handlePlugins(
        post(secret).req,
        post(secret).url,
        db,
        user(),
        hub,
        undefined,
        agent,
      )

    expect(await (await call("hunter2"))?.json()).toEqual({
      ok: true,
      secured: true,
    })
    expect(db.installedPlugin("a", "hook-pro")?.webhookToken).toBe("hunter2")

    await call("n3w")
    expect(db.installedPlugin("a", "hook-pro")?.webhookToken).toBe("n3w")

    expect(await (await call(""))?.json()).toEqual({ ok: true, secured: false })
    expect(db.installedPlugin("a", "hook-pro")?.webhookToken).toBeNull()

    expect((await call(42))?.status).toBe(400)
    expect((await call("x".repeat(129)))?.status).toBe(400)
    expect(db.installedPlugin("a", "hook-pro")?.webhookToken).toBeNull()
  })

  test("404 unknown; non-public plugin reports enabled:false and refuses POST", async () => {
    const missing = route("/api/plugins/installed/unknown/webhook", "GET")
    expect(
      (
        await handlePlugins(
          missing.req,
          missing.url,
          db,
          user(),
          hub,
          undefined,
          true,
        )
      )?.status,
    ).toBe(404)

    webhookRow("plain-pro", { public: false })
    const get = route("/api/plugins/installed/plain-pro/webhook", "GET")
    expect(
      await (
        await handlePlugins(get.req, get.url, db, user(), hub, undefined, true)
      )?.json(),
    ).toEqual({ enabled: false })
    const post = route("/api/plugins/installed/plain-pro/webhook", "POST", {
      secret: "x",
    })
    expect(
      (
        await handlePlugins(
          post.req,
          post.url,
          db,
          user(),
          hub,
          undefined,
          true,
        )
      )?.status,
    ).toBe(400)
  })

  test("endpoint/verify: the page route's principals, typed refusals, and no secret in the answer (#416)", async () => {
    const ask = (id: string, agent = true) => {
      const r = route(`/api/plugins/installed/${id}/endpoint/verify`, "GET")
      return handlePlugins(r.req, r.url, db, user(), hub, undefined, agent)
    }
    // Not the generic "not found": the CLI reads that as an older plane.
    const missing = await ask("unknown")
    expect(missing?.headers.get("cache-control")).toBe("private, no-store")
    expect(missing?.status).toBe(404)
    expect(await missing?.json()).toEqual({ error: "unknown is not installed" })

    webhookRow("plain-pro", { public: false })
    expect((await ask("plain-pro"))?.status).toBe(400)

    webhookRow("hook-pro")
    db.setInstalledPluginWebhookToken("a", "hook-pro", "s3cret-hook")
    delete process.env.OPEN_BOT_PUBLIC_URL
    // The dashboard (session) and the agent token both reach it.
    for (const agent of [true, false]) {
      const res = await ask("hook-pro", agent)
      expect(res?.status).toBe(200)
      expect(res?.headers.get("cache-control")).toBe("private, no-store")
      const text = await res!.text()
      expect(text).not.toContain("s3cret-hook")
      expect(JSON.parse(text)).toMatchObject({
        pluginId: "hook-pro",
        publicOrigin: "",
        route: "/",
        public: null,
        ok: false,
      })
    }
    const post = route("/api/plugins/installed/hook-pro/endpoint/verify", "POST")
    // A read: any other method is not this route's.
    expect(
      (
        await handlePlugins(post.req, post.url, db, user(), hub, undefined, true)
      )?.status,
    ).not.toBe(200)
  })

  test("instance public origin: admin sets and clears it, webhooks prefer it over the env", async () => {
    webhookRow("hook-pro")
    process.env.OPEN_BOT_PUBLIC_URL = "https://env.test/"
    const admin = user({ role: "admin" })

    const setOrigin = route("/api/plugins/policy", "PUT", {
      publicOrigin: "https://setting.test//",
    })
    const setRes = await handlePlugins(
      setOrigin.req,
      setOrigin.url,
      db,
      admin,
      hub,
    )
    expect(setRes?.status).toBe(200)
    expect(await setRes?.json()).toMatchObject({
      publicOrigin: "https://setting.test",
    })
    expect(db.getSetting("public_origin")).toBe("https://setting.test")

    // Policy GET reports it to every principal; webhook GET prefers it.
    const policyGet = route("/api/plugins/policy", "GET")
    expect(
      await (
        await handlePlugins(policyGet.req, policyGet.url, db, user(), hub)
      )?.json(),
    ).toMatchObject({ publicOrigin: "https://setting.test" })
    const get = route("/api/plugins/installed/hook-pro/webhook", "GET")
    const agent = await handlePlugins(
      get.req,
      get.url,
      db,
      user(),
      hub,
      undefined,
      true,
    )
    expect((await agent?.json())?.publicUrl).toBe(
      "https://setting.test/hooks/a/hook-pro/",
    )

    // Clearing falls back to the env origin.
    const clearOrigin = route("/api/plugins/policy", "PUT", {
      publicOrigin: "",
    })
    await handlePlugins(clearOrigin.req, clearOrigin.url, db, admin, hub)
    expect(db.getSetting("public_origin")).toBe("")
    const fallback = await handlePlugins(
      get.req,
      get.url,
      db,
      user(),
      hub,
      undefined,
      true,
    )
    expect((await fallback?.json())?.publicUrl).toBe(
      "https://env.test/hooks/a/hook-pro/",
    )

    // Bad origins are rejected, and non-admins cannot write the setting.
    for (const bad of ["ftp://x.test", "https://x.test/path", "not a url"]) {
      const badRes = await handlePlugins(
        route("/api/plugins/policy", "PUT", { publicOrigin: bad }).req,
        route("/api/plugins/policy", "PUT", { publicOrigin: bad }).url,
        db,
        admin,
        hub,
      )
      expect(badRes?.status).toBe(400)
    }
    expect(db.getSetting("public_origin")).toBe("")
    const denied = await handlePlugins(
      route("/api/plugins/policy", "PUT", { publicOrigin: "https://x.test" })
        .req,
      route("/api/plugins/policy", "PUT", { publicOrigin: "https://x.test" })
        .url,
      db,
      user(),
      hub,
    )
    expect(denied?.status).toBe(403)
    expect(db.getSetting("public_origin")).toBe("")
  })
})

describe("vendored payload proofs on the validate route", () => {
  // `ob-plugin validate` sends one digest per files[] entry that declares
  // `vendored` (#292); the route asks the npm registry whether each is the
  // published file's. The registry here is in memory — each package's
  // document and the tarball it lists, streamed in pieces — swapped in for
  // the global fetch.
  let db: Db
  const realFetch = globalThis.fetch
  const temp: string[] = []
  // The registry stands in for the global fetch for one test.
  const serve = (fetchImpl: FetchLike) => {
    globalThis.fetch = fetchImpl as typeof fetch
  }
  beforeEach(() => {
    db = openDatabase(join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"))
    db.createUser(user())
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    delete process.env.OPEN_BOT_VENDORED_REQUEST_TIMEOUT_MS
    for (const dir of temp.splice(0))
      rmSync(dir, { recursive: true, force: true })
  })

  // A real npm-style tarball, built with tar: every file under package/.
  function tarballOf(files: Record<string, string>): Uint8Array {
    const dir = mkdtempSync(join(tmpdir(), "vendored-"))
    temp.push(dir)
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(join(dir, "package", path, ".."), { recursive: true })
      writeFileSync(join(dir, "package", path), body)
    }
    const out = join(dir, "out.tgz")
    const built = Bun.spawnSync([
      "tar",
      "--format=gnu",
      "-czf",
      out,
      "-C",
      dir,
      "package",
    ])
    if (built.exitCode !== 0)
      throw new Error(new TextDecoder().decode(built.stderr))
    return new Uint8Array(readFileSync(out))
  }

  const encode = (text: string) => new TextEncoder().encode(text)
  const digestOf = (text: string) => sha256Hex(encode(text))
  const DAY_MS = 86_400_000
  const renderer = "export const katex = { render() {} }\n"
  const theme = "body { margin: 0 }\n"

  type PackageRoute = {
    // The version's files; null serves no tarball (a 404).
    files?: Record<string, string> | null
    // When the version was published, in days ago; null: it does not say.
    days?: number | null
    // The document's status.
    status?: number
    // What the document lists; "wrong" is the digest of other bytes.
    integrity?: string | null | "wrong"
    // The tarball request never answers until it is aborted.
    hang?: boolean
    // The tarball request waits for this before it answers.
    gate?: Promise<void>
    // A content-length the tarball answer lies with.
    announced?: number
  }

  // The registry, in memory: one document per package (its one version,
  // `1.0.0`, and when it was published — forty days ago unless said) and the
  // tarball that version lists.
  function registry(routes: Record<string, PackageRoute>) {
    const urls: string[] = []
    const inFlight = { now: 0, most: 0 }
    const aborts = { count: 0 }
    const pulls: Record<string, number> = {}
    const documents = new Map<string, string>()
    const tarballs = new Map<string, Uint8Array>()
    const build = async () => {
      for (const [name, route] of Object.entries(routes)) {
        const tarball = tarballOf(
          route.files ?? { "dist/renderer.mjs": renderer },
        )
        tarballs.set(name, tarball)
        const integrity =
          route.integrity === "wrong"
            ? `sha512-${btoa(String.fromCharCode(7).repeat(64))}`
            : (route.integrity ??
              `sha512-${btoa(
                Array.from(
                  new Uint8Array(
                    await crypto.subtle.digest(
                      "SHA-512",
                      tarball as BufferSource,
                    ),
                  ),
                  (byte) => String.fromCharCode(byte),
                ).join(""),
              )}`)
        documents.set(
          name,
          JSON.stringify({
            name,
            versions: {
              "1.0.0": {
                name,
                version: "1.0.0",
                dist: {
                  tarball: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`,
                  integrity,
                },
              },
            },
            time: {
              "1.0.0":
                route.days === null
                  ? undefined
                  : new Date(
                      Date.now() - (route.days ?? 40) * DAY_MS,
                    ).toISOString(),
            },
          }),
        )
      }
    }
    // A response whose body is the stream itself, in pieces: a cancel and a
    // pull reach the source, which a real Response would hide.
    const answer = (
      bytes: Uint8Array,
      status: number,
      counted: () => void,
      cancelled: () => void,
      headers: Record<string, string> = {},
    ): Response => {
      let rest = bytes
      return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(headers),
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            counted()
            if (rest.byteLength === 0) {
              controller.close()
              return
            }
            controller.enqueue(rest.subarray(0, 1000))
            rest = rest.subarray(1000)
          },
          cancel() {
            cancelled()
          },
        }),
      } as unknown as Response
    }
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input)
      urls.push(url)
      const match = /^https:\/\/registry\.npmjs\.org\/([^/]+)(\/-.+)?$/.exec(
        url,
      )
      const name = match?.[1]
      const route = name ? routes[name] : undefined
      if (!name || !route) return new Response("not found", { status: 404 })
      if (match?.[2]) {
        inFlight.now += 1
        inFlight.most = Math.max(inFlight.most, inFlight.now)
        try {
          if (route.hang)
            await new Promise<void>((_, reject) =>
              init?.signal?.addEventListener("abort", () => {
                aborts.count += 1
                reject(new DOMException("aborted", "AbortError"))
              }),
            )
          await route.gate
          return answer(
            route.files === null
              ? new Uint8Array()
              : (tarballs.get(name) ?? new Uint8Array()),
            route.files === null ? 404 : 200,
            () => {
              pulls[name] = (pulls[name] ?? 0) + 1
            },
            () => {},
            route.announced
              ? { "content-length": String(route.announced) }
              : {},
          )
        } finally {
          inFlight.now -= 1
        }
      }
      return answer(
        encode(documents.get(name) ?? "{}"),
        route.status ?? 200,
        () => {},
        () => {},
      )
    }
    return { fetchImpl, urls, inFlight, aborts, pulls, build }
  }

  function manifestOf(
    files: { source: string; path: string; package?: string }[],
  ) {
    return {
      ...manifest,
      files: files.map((file) => ({
        name: file.source.replace(/[^a-z0-9]+/g, "-"),
        source: file.source,
        exec: false,
        vendored: {
          name: file.package ?? "pkg",
          version: "1.0.0",
          path: file.path,
        },
      })),
    }
  }
  const entry = async (path: string, text: string, index?: number) => ({
    ...(index === undefined ? {} : { index }),
    name: "pkg",
    version: "1.0.0",
    path,
    sha256: await digestOf(text),
  })

  async function validate(body: unknown, holdOpen?: () => void) {
    const { req, url } = route("/api/plugins/validate", "POST", body)
    const res = await handlePlugins(req, url, db, user(), hub, holdOpen)
    return {
      status: res?.status,
      body: (await res?.json()) as Record<string, unknown>,
    }
  }

  test("proves each declared digest by its index, one pass per package version", async () => {
    const source = registry({
      pkg: {
        files: { "dist/renderer.mjs": renderer, "dist/theme.css": theme },
      },
    })
    await source.build()
    serve(source.fetchImpl)
    const { status, body } = await validate({
      manifest: manifestOf([
        { source: "vendor/katex.mjs", path: "dist/renderer.mjs" },
        { source: "vendor/theme.css", path: "dist/theme.css" },
      ]),
      vendored: [
        await entry("dist/theme.css", theme, 0),
        await entry("dist/renderer.mjs", renderer, 1),
      ],
    })
    expect(status).toBe(200)
    expect(body.ok).toBe(true)
    expect(typeof body.permissions).toBe("object")
    const rows = body.vendored as Record<string, unknown>[]
    expect(rows.map((row) => [row.index, row.path, row.state])).toEqual([
      [0, "dist/theme.css", "verified"],
      [1, "dist/renderer.mjs", "verified"],
    ])
    expect(rows[0]?.sha256).toBe(await digestOf(theme))
    expect(Date.parse(rows[0]?.publishedAt as string)).toBeGreaterThan(
      Date.now() - 41 * DAY_MS,
    )
    // Two files of one package version: one document, one tarball.
    expect(source.urls).toEqual([
      "https://registry.npmjs.org/pkg",
      "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
    ])
  })

  test("package versions are proved two at a time, each from its own tarball", async () => {
    const gates = new Map<string, () => void>()
    const routes: Record<string, PackageRoute> = {}
    for (const name of ["a", "b", "c", "d"])
      routes[name] = {
        gate: new Promise<void>((resolve) => gates.set(name, resolve)),
      }
    const source = registry(routes)
    await source.build()
    serve(source.fetchImpl)
    const names = Object.keys(routes)
    const sent = await Promise.all(
      names.map(async (name, index) => ({
        index,
        name,
        version: "1.0.0",
        path: "dist/renderer.mjs",
        sha256: await digestOf(renderer),
      })),
    )
    let settled = false
    const pending = validate({
      manifest: manifestOf(
        names.map((name) => ({
          source: `vendor/${name}.mjs`,
          path: "dist/renderer.mjs",
          package: name,
        })),
      ),
      vendored: sent,
    }).then((result) => {
      settled = true
      return result
    })
    // Two tarballs are in flight; the other two versions are not begun.
    const settledBy = async (condition: () => boolean) => {
      for (let waited = 0; !condition() && waited < 1000; waited++)
        await new Promise((resolve) => setTimeout(resolve, 5))
      return condition()
    }
    expect(await settledBy(() => source.inFlight.now === 2)).toBe(true)
    expect(settled).toBe(false)
    const tarballsAsked = () =>
      source.urls
        .filter((url) => url.includes("/-/"))
        .map((url) => url.replace(/.*registry\.npmjs\.org\/([^/]+)\/-.*/, "$1"))
    expect(tarballsAsked().sort()).toEqual(["a", "b"])
    // One version finishing lets the next begin; never more than two.
    gates.get("a")?.()
    expect(await settledBy(() => tarballsAsked().includes("c"))).toBe(true)
    expect(tarballsAsked().sort()).toEqual(["a", "b", "c"])
    gates.get("b")?.()
    gates.get("c")?.()
    gates.get("d")?.()
    const { body } = await pending
    expect(settled).toBe(true)
    expect(
      (body.vendored as { state: string }[]).map((row) => row.state),
    ).toEqual(names.map(() => "verified"))
    expect(source.inFlight.most).toBe(2)
    expect(tarballsAsked().sort()).toEqual(["a", "b", "c", "d"])
  })

  test("when the budget runs out, what did not answer is unavailable and what was not begun is not requested", async () => {
    process.env.OPEN_BOT_VENDORED_REQUEST_TIMEOUT_MS = "300"
    const routes: Record<string, PackageRoute> = {}
    for (const name of ["a", "b", "c", "d"]) routes[name] = { hang: true }
    const source = registry(routes)
    await source.build()
    serve(source.fetchImpl)
    const names = Object.keys(routes)
    const sent = await Promise.all(
      names.map(async (name, index) => ({
        index,
        name,
        version: "1.0.0",
        path: "dist/renderer.mjs",
        sha256: await digestOf(renderer),
      })),
    )
    let held = 0
    const { status, body } = await validate(
      {
        manifest: manifestOf(
          names.map((name) => ({
            source: `vendor/${name}.mjs`,
            path: "dist/renderer.mjs",
            package: name,
          })),
        ),
        vendored: sent,
      },
      () => {
        held += 1
      },
    )
    expect(status).toBe(200)
    expect(body.vendored).toEqual(
      names.map((name, index) => ({
        index,
        name,
        version: "1.0.0",
        path: "dist/renderer.mjs",
        state: "unavailable",
        detail:
          "the request's 300 ms budget ran out before this declaration was verified",
      })),
    )
    // The two that were in flight were aborted; the other two were never asked.
    expect(source.aborts.count).toBe(2)
    expect(source.urls.filter((url) => url.includes("/-/")).length).toBe(2)
    // The request can outlast the listener's idle limit: it is held open.
    expect(held).toBeGreaterThan(0)
  })

  test("the request's budget is clamped to what the CLI waits", () => {
    delete process.env.OPEN_BOT_VENDORED_REQUEST_TIMEOUT_MS
    expect(vendoredRequestTimeoutMs()).toBe(30_000)
    process.env.OPEN_BOT_VENDORED_REQUEST_TIMEOUT_MS = "250"
    expect(vendoredRequestTimeoutMs()).toBe(250)
    process.env.OPEN_BOT_VENDORED_REQUEST_TIMEOUT_MS = "9999999"
    expect(vendoredRequestTimeoutMs()).toBe(40_000)
    process.env.OPEN_BOT_VENDORED_REQUEST_TIMEOUT_MS = "nonsense"
    expect(vendoredRequestTimeoutMs()).toBe(30_000)
  })

  test("nothing is read of a tarball announced past its cap", async () => {
    const source = registry({ pkg: { announced: 400_000_000 } })
    await source.build()
    serve(source.fetchImpl)
    const { body } = await validate({
      manifest: manifestOf([
        { source: "vendor/katex.mjs", path: "dist/renderer.mjs" },
      ]),
      vendored: [await entry("dist/renderer.mjs", renderer, 0)],
    })
    expect(body.vendored).toMatchObject([
      {
        index: 0,
        state: "unavailable",
        detail: "the package's tarball is larger than the 100 MiB limit",
      },
    ])
    // Only the chunk a stream fetches for itself.
    expect(source.pulls.pkg ?? 0).toBeLessThanOrEqual(1)
  })

  test("a digest that is not the published file's is a mismatch naming both digests", async () => {
    const source = registry({ pkg: {} })
    await source.build()
    serve(source.fetchImpl)
    const changed = renderer.replace("render", "danger")
    const { body } = await validate({
      manifest: manifestOf([
        { source: "vendor/katex.mjs", path: "dist/renderer.mjs" },
      ]),
      vendored: [await entry("dist/renderer.mjs", changed, 0)],
    })
    expect(body.vendored).toMatchObject([
      {
        index: 0,
        state: "mismatch",
        sha256: await digestOf(renderer),
        detail: `the file's sha256 is ${await digestOf(changed)}; the published file's is ${await digestOf(renderer)}`,
      },
    ])
    expect(
      Date.parse(
        (body.vendored as Record<string, unknown>[])[0]?.publishedAt as string,
      ),
    ).not.toBeNaN()
  })

  test("what the registry contradicts is unavailable, each with its own reason", async () => {
    const declared = manifestOf([
      { source: "vendor/katex.mjs", path: "dist/renderer.mjs" },
    ])
    const cases: [string, PackageRoute, string][] = [
      [
        "a version the registry does not list",
        { status: 404 },
        "the registry answered 404 for pkg@1.0.0",
      ],
      [
        "a tarball that is not served",
        { files: null },
        "the tarball could not be fetched (404)",
      ],
      [
        "a tarball that is not the one the registry hashed",
        { integrity: "wrong" },
        "the tarball does not match the integrity the registry lists for it",
      ],
      [
        "a version published yesterday",
        { days: 1 },
        "pkg@1.0.0 was published 1 day ago; a vendored file must come from a version published at least 14 days ago",
      ],
      [
        "a version the registry dates not",
        { days: null },
        "the registry lists no publication time for pkg@1.0.0",
      ],
    ]
    for (const [label, route, detail] of cases) {
      const source = registry({ pkg: route })
      await source.build()
      serve(source.fetchImpl)
      const { body } = await validate({
        manifest: declared,
        vendored: [await entry("dist/renderer.mjs", renderer, 0)],
      })
      expect(body.vendored, label).toMatchObject([
        { index: 0, state: "unavailable", detail },
      ])
    }
    // A file the package does not contain.
    const source = registry({ pkg: {} })
    await source.build()
    serve(source.fetchImpl)
    const { body } = await validate({
      manifest: manifestOf([
        { source: "vendor/missing.css", path: "dist/missing.css" },
      ]),
      vendored: [await entry("dist/missing.css", renderer, 0)],
    })
    expect(body.vendored).toMatchObject([
      {
        state: "unavailable",
        detail: "dist/missing.css is not a file in pkg@1.0.0",
      },
    ])
  })

  test("an entry that is not the manifest's own declaration, misindexed or without a digest, is a 400 naming it", async () => {
    const source = registry({ pkg: {} })
    await source.build()
    serve(source.fetchImpl)
    const declared = manifestOf([
      { source: "vendor/katex.mjs", path: "dist/renderer.mjs" },
    ])
    const stranger = await validate({
      manifest: declared,
      vendored: [
        {
          index: 0,
          name: "other",
          version: "1.0.0",
          path: "dist/renderer.mjs",
          sha256: await digestOf(renderer),
        },
      ],
    })
    expect(stranger.status).toBe(400)
    expect(stranger.body.error).toBe(
      "vendored[0] (other@1.0.0 dist/renderer.mjs) is not a files[] entry's own vendored declaration in this manifest",
    )
    // A verdict is read back by position: an entry that claims another
    // position would hand its verdict to a different file.
    const misindexed = await validate({
      manifest: declared,
      vendored: [await entry("dist/renderer.mjs", renderer, 3)],
    })
    expect(misindexed.status).toBe(400)
    expect(misindexed.body.error).toBe(
      "vendored[0] says it is entry 3; entries are answered by their position",
    )
    const otherPath = await validate({
      manifest: declared,
      vendored: [await entry("dist/missing.mjs", renderer, 0)],
    })
    expect(otherPath.status).toBe(400)
    expect(otherPath.body.error).toContain(
      "vendored[0] (pkg@1.0.0 dist/missing.mjs)",
    )
    const short = await validate({
      manifest: declared,
      vendored: [
        {
          index: 0,
          name: "pkg",
          version: "1.0.0",
          path: "dist/renderer.mjs",
          sha256: "abc",
        },
      ],
    })
    expect(short.status).toBe(400)
    expect(short.body.error).toBe(
      "vendored[0] (pkg@1.0.0 dist/renderer.mjs) carries no sha256 digest (64 hex characters)",
    )
    // None of them reached the registry.
    expect(source.urls).toEqual([])
  })

  test("at most 64 entries are verified in one request", async () => {
    const source = registry({ pkg: {} })
    await source.build()
    serve(source.fetchImpl)
    const one = await entry("dist/renderer.mjs", renderer, 0)
    const { status, body } = await validate({
      manifest: manifestOf([
        { source: "vendor/katex.mjs", path: "dist/renderer.mjs" },
      ]),
      vendored: Array.from({ length: 65 }, (_, index) => ({ ...one, index })),
    })
    expect(status).toBe(400)
    expect(body.error).toBe(
      "vendored lists 65 entries; at most 64 are verified in one request",
    )
    expect(source.urls).toEqual([])
  })

  test("a manifest the route refuses is never asked about, and neither is a list that is not one", async () => {
    const source = registry({ pkg: {} })
    await source.build()
    serve(source.fetchImpl)
    const invalid = await validate({
      manifest: {
        ...manifestOf([
          { source: "vendor/katex.mjs", path: "dist/renderer.mjs" },
        ]),
        version: "nope!",
      },
      vendored: [await entry("dist/renderer.mjs", renderer, 0)],
    })
    expect(invalid.status).toBe(400)
    expect(invalid.body.ok).toBe(false)
    // A manifest that declares vendored on an executable is refused too, by
    // the validator's own rule.
    const executable = await validate({
      manifest: {
        ...manifest,
        files: [
          {
            name: "tool",
            source: "tool.sh",
            vendored: {
              name: "pkg",
              version: "1.0.0",
              path: "dist/renderer.mjs",
            },
          },
        ],
      },
      vendored: [await entry("dist/renderer.mjs", renderer, 0)],
    })
    expect(executable.status).toBe(400)
    expect(JSON.stringify(executable.body.issues)).toContain(
      "file.vendored requires exec: false",
    )
    const notAList = await validate({
      manifest: manifestOf([
        { source: "vendor/katex.mjs", path: "dist/renderer.mjs" },
      ]),
      vendored: { name: "pkg" },
    })
    expect(notAList.status).toBe(400)
    expect(notAList.body.error).toBe(
      "vendored must be an array of {index, name, version, path, sha256}",
    )
    expect(source.urls).toEqual([])
  })

  test('only the body\'s own reading answers "invalid json"', async () => {
    const { req, url } = route("/api/plugins/validate", "POST")
    const broken = new Request(req, { body: "{not json" })
    const res = await handlePlugins(broken, url, db, user(), hub)
    expect(res?.status).toBe(400)
    expect(await res?.json()).toEqual({ error: "invalid json" })
    // A body that is JSON and nothing else.
    const nulls = await validate(null)
    expect(nulls.status).toBe(400)
    expect(nulls.body).toEqual({ error: "invalid json" })
  })

  // Waits until the condition holds, for as long as a second.
  const settledBy = async (condition: () => boolean) => {
    for (let waited = 0; !condition() && waited < 1000; waited += 5)
      await new Promise((resolve) => setTimeout(resolve, 5))
    return condition()
  }
  const checkOf = async (name: string, index = 0) => ({
    index,
    name,
    version: "1.0.0",
    path: "dist/renderer.mjs",
    sha256: await digestOf(renderer),
  })
  const declaring = (names: string[]) => ({
    manifest: manifestOf(
      names.map((name) => ({
        source: `vendor/${name}.mjs`,
        path: "dist/renderer.mjs",
        package: name,
      })),
    ),
  })

  test("an account holds at most two vendored checks at once: a third is refused with a time to wait, and a finished one frees its place", async () => {
    const gates = new Map<string, () => void>()
    const routes: Record<string, PackageRoute> = {}
    for (const name of ["a", "b"])
      routes[name] = {
        gate: new Promise<void>((resolve) => gates.set(name, resolve)),
      }
    const source = registry(routes)
    await source.build()
    serve(source.fetchImpl)
    const ask = async (who: User, body: unknown) => {
      const { req, url } = route("/api/plugins/validate", "POST", body)
      const res = await handlePlugins(req, url, db, who, hub)
      return {
        status: res?.status,
        body: (await res?.json()) as Record<string, unknown>,
      }
    }
    const first = ask(user(), {
      ...declaring(["a"]),
      vendored: [await checkOf("a")],
    })
    const second = ask(user(), {
      ...declaring(["b"]),
      vendored: [await checkOf("b")],
    })
    expect(await settledBy(() => source.inFlight.now === 2)).toBe(true)
    // A third for the same account is refused before it streams anything,
    // and told how long to wait.
    const asked = source.urls.length
    const third = await ask(user(), {
      ...declaring(["a"]),
      vendored: [await checkOf("a")],
    }).catch((error: unknown) => error)
    expect(third).toBeInstanceOf(RetryableError)
    expect(third).toMatchObject({
      status: 429,
      code: "vendored_requests_busy",
      retryAfter: 5,
    })
    const answer = httpErrorResponse(third)
    expect(answer.headers.get("retry-after")).toBe("5")
    expect(await answer.json()).toEqual({
      error:
        "2 vendored checks are already running for this account; at most 2 run at once",
      code: "vendored_requests_busy",
      retryable: true,
      retryAfter: 5,
    })
    expect(source.urls.length).toBe(asked)
    // Another account's check is not held by this one, and an empty list
    // streams nothing, so it takes no place.
    const other = user({ id: "b", email: "b@localhost" })
    db.createUser(other)
    const theirs = ask(other, {
      ...declaring(["a"]),
      vendored: [await checkOf("a")],
    })
    const empty = await ask(user(), { ...declaring(["a"]), vendored: [] })
    expect(empty.status).toBe(200)
    // Finished checks give their places back.
    for (const open of gates.values()) open()
    for (const { status, body } of await Promise.all([first, second, theirs])) {
      expect(status).toBe(200)
      expect((body.vendored as { state: string }[])[0]?.state).toBe("verified")
    }
    const again = await ask(user(), {
      ...declaring(["a"]),
      vendored: [await checkOf("a")],
    })
    expect(again.status).toBe(200)
    expect((again.body.vendored as { state: string }[])[0]?.state).toBe(
      "verified",
    )
  })

  test("a check whose caller goes away is stopped: its tarballs are aborted, what was not proved says so, and the place is free", async () => {
    // Short enough that a check which ignored its caller ends here too —
    // with other words.
    process.env.OPEN_BOT_VENDORED_REQUEST_TIMEOUT_MS = "400"
    const routes: Record<string, PackageRoute> = {}
    for (const name of ["a", "b", "c", "d"]) routes[name] = { hang: true }
    const source = registry(routes)
    await source.build()
    serve(source.fetchImpl)
    const names = Object.keys(routes)
    const checks = await Promise.all(names.map((name, i) => checkOf(name, i)))
    const caller = new AbortController()
    const { req, url } = route("/api/plugins/validate", "POST", {
      ...declaring(names),
      vendored: checks,
    })
    const begun = Date.now()
    const pending = handlePlugins(
      new Request(req, { signal: caller.signal }),
      url,
      db,
      user(),
      hub,
    )
    expect(await settledBy(() => source.inFlight.now === 2)).toBe(true)
    caller.abort()
    const res = await pending
    // Not the budget: the caller.
    expect(Date.now() - begun).toBeLessThan(400)
    expect(res?.status).toBe(200)
    expect((await res?.json()) as Record<string, unknown>).toEqual({
      ok: true,
      vendored: names.map((name, index) => ({
        index,
        name,
        version: "1.0.0",
        path: "dist/renderer.mjs",
        state: "unavailable",
        detail:
          "the request was ended by its caller before this declaration was verified",
      })),
      permissions: expect.anything(),
    })
    // The two in flight were aborted; the other two were never asked.
    expect(source.aborts.count).toBe(2)
    expect(source.urls.filter((url) => url.includes("/-/")).length).toBe(2)
    // The account's place is free.
    const fresh = registry({
      pkg: { files: { "dist/renderer.mjs": renderer } },
    })
    await fresh.build()
    serve(fresh.fetchImpl)
    const { status, body } = await validate({
      manifest: manifestOf([
        { source: "vendor/katex.mjs", path: "dist/renderer.mjs" },
      ]),
      vendored: [await entry("dist/renderer.mjs", renderer, 0)],
    })
    expect(status).toBe(200)
    expect((body.vendored as { state: string }[])[0]?.state).toBe("verified")
  })
})

describe("plugin compat-test route & publicInstalled", () => {
  let dir: string
  let db: Db
  const hub = { emit: () => {} }
  const testUser = (overrides: Partial<User> = {}): User => ({
    id: "u1",
    email: "alice@example.com",
    passwordHash: "x",
    role: "user",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
    ...overrides,
  })
  const sampleManifest: PluginManifest = {
    id: "compat-demo",
    name: "Compat Demo",
    version: "1.0.0",
    description: "Compat demo plugin",
    author: "tester",
    repo: "owner/compat-demo",
    category: "utilities",
    tags: [],
    compatibility: { minApiVersion: "1.1.0" },
    files: [{ name: "server.ts", source: "server/server.ts", exec: true }],
    dashboard: {
      pages: { entry: "server.ts" },
    },
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ob-plugins-compat-"))
    db = openDatabase(join(dir, "db.sqlite"))
    db.createInstalledPlugin({
      id: "inst-compat-1",
      userId: "u1",
      pluginId: "compat-demo",
      version: "1.0.0",
      manifest: JSON.stringify(sampleManifest),
      readme: null,
      enabled: true,
      applied: JSON.stringify({
        ...emptyAppliedLog(),
        usesPluginServer: true,
        compatTest: {
          frameworkVersion: "1.1.0",
          pluginVersion: "1.0.0",
          ok: false,
          ranAt: 1700000000000,
          summary: "1 failed check",
          failedChecks: ["healthz: expected 200"],
        },
      }),
      createdAt: 1,
      updatedAt: 1,
    })
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test("GET /api/plugins/installed exposes usesPluginServer and compatTest", async () => {
    const url = new URL("http://control.test/api/plugins/installed")
    const req = new Request(url, { method: "GET" })
    const res = await handlePlugins(req, url, db, testUser(), hub)
    expect(res?.status).toBe(200)
    const body = (await res?.json()) as {
      plugins: Array<{
        pluginId: string
        usesPluginServer: boolean
        compatTest: { ok: boolean; failedChecks: string[] } | null
      }>
    }
    const row = body.plugins.find((p) => p.pluginId === "compat-demo")
    expect(row?.usesPluginServer).toBe(true)
    expect(row?.compatTest).toMatchObject({
      ok: false,
      failedChecks: ["healthz: expected 200"],
    })
  })

  test("POST /api/plugins/installed/:id/compat-test enforces session-only, CSRF, and validation", async () => {
    const url = new URL(
      "http://control.test/api/plugins/installed/compat-demo/compat-test",
    )

    // Desktop agent bearer token is refused with 403
    const agentRes = await handlePlugins(
      new Request(url, { method: "POST" }),
      url,
      db,
      testUser(),
      hub,
      undefined,
      true,
    )
    expect(agentRes?.status).toBe(403)

    // Authorization header is refused with 403
    const authHdrRes = await handlePlugins(
      new Request(url, {
        method: "POST",
        headers: { authorization: "Bearer some-token" },
      }),
      url,
      db,
      testUser(),
      hub,
      undefined,
      false,
    )
    expect(authHdrRes?.status).toBe(403)

    // Cross-site fetch is refused with 403
    const crossSiteRes = await handlePlugins(
      new Request(url, {
        method: "POST",
        headers: { "sec-fetch-site": "cross-site" },
      }),
      url,
      db,
      testUser(),
      hub,
      undefined,
      false,
    )
    expect(crossSiteRes?.status).toBe(403)

    // Disabled user is refused with 403
    const disabledUserRes = await handlePlugins(
      new Request(url, { method: "POST" }),
      url,
      db,
      testUser({ disabled: true }),
      hub,
      undefined,
      false,
    )
    expect(disabledUserRes?.status).toBe(403)

    // Invalid plugin id -> 400
    const badIdUrl = new URL(
      "http://control.test/api/plugins/installed/BAD_ID!/compat-test",
    )
    const badIdRes = await handlePlugins(
      new Request(badIdUrl, { method: "POST" }),
      badIdUrl,
      db,
      testUser(),
      hub,
      undefined,
      false,
    )
    expect(badIdRes?.status).toBe(400)

    // Missing plugin -> 404
    const missingUrl = new URL(
      "http://control.test/api/plugins/installed/not-installed/compat-test",
    )
    const missingRes = await handlePlugins(
      new Request(missingUrl, { method: "POST" }),
      missingUrl,
      db,
      testUser(),
      hub,
      undefined,
      false,
    )
    expect(missingRes?.status).toBe(404)

    // Disabled plugin -> 400
    db.setInstalledPluginEnabled("u1", "compat-demo", false)
    const disabledPluginRes = await handlePlugins(
      new Request(url, { method: "POST" }),
      url,
      db,
      testUser(),
      hub,
      undefined,
      false,
    )
    expect(disabledPluginRes?.status).toBe(400)
  })
})

describe("GET /api/plugins/market query forwarding", () => {
  test("forwards valid search, category, price, sort, limit and offset params", () => {
    const valid = marketSearchParams(
      new URL(
        "http://control.test/api/plugins/market?q=%20weather%20&category=ai&price=paid&sort=new&limit=12&offset=24",
      ),
    )
    expect(valid.get("q")).toBe("weather")
    expect(valid.get("category")).toBe("ai")
    expect(valid.get("price")).toBe("paid")
    expect(valid.get("sort")).toBe("new")
    expect(valid.get("limit")).toBe("12")
    expect(valid.get("offset")).toBe("24")

    const clamped = marketSearchParams(
      new URL(
        "http://control.test/api/plugins/market?price=bogus&sort=bogus&limit=500&offset=-5",
      ),
    )
    expect(clamped.get("price")).toBeNull()
    expect(clamped.get("sort")).toBeNull()
    expect(clamped.get("limit")).toBe("100")
    expect(clamped.get("offset")).toBeNull()

    const floorLimit = marketSearchParams(
      new URL("http://control.test/api/plugins/market?limit=0&offset=0"),
    )
    expect(floorLimit.get("limit")).toBe("1")
    expect(floorLimit.get("offset")).toBe("0")
  })
})

describe("community trust route guards", () => {
  test("trust mutations reject desktop agents (human_only) and require a personal marketplace key", async () => {
    const db = openDatabase(":memory:")
    db.createUser(user({ id: "u1", email: "alice@localhost", role: "admin" }))
    db.setSetting("marketplace_api_key", "obm_instance_key")
    const hub = { emit: () => undefined }
    const u = () => db.userById("u1")!
    const url = new URL("http://control.test/api/plugins/market/video-studio/trust")

    try {
      // 1. Desktop agent token (agent=true) is refused on POST & DELETE
      for (const method of ["POST", "DELETE"] as const) {
        const res = await handlePlugins(
          new Request(url, {
            method,
            headers: { "content-type": "application/json" },
            body:
              method === "POST"
                ? JSON.stringify({ verdict: "trustworthy" })
                : undefined,
          }),
          url,
          db,
          u(),
          hub,
          undefined,
          true,
        )
        expect(res?.status).toBe(403)
        expect(await res?.json()).toMatchObject({ code: "human_only" })
      }

      // 2. Cross-origin / missing-origin cookie mutation -> 403 csrf_rejected
      const noOrigin = await handlePlugins(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ verdict: "trustworthy" }),
        }),
        url,
        db,
        u(),
        hub,
        undefined,
        false,
      )
      expect(noOrigin?.status).toBe(403)
      expect(await noOrigin?.json()).toMatchObject({ code: "csrf_rejected" })

      // 3. Authorization header (even when agent=false) -> 403 human_only
      const withAuthHeader = await handlePlugins(
        new Request(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://control.test",
            authorization: "Bearer some-token",
          },
          body: JSON.stringify({ verdict: "trustworthy" }),
        }),
        url,
        db,
        u(),
        hub,
        undefined,
        false,
      )
      expect(withAuthHeader?.status).toBe(403)
      expect(await withAuthHeader?.json()).toMatchObject({ code: "human_only" })

      // 4. Same-origin human without personal marketplace key -> 400 marketplace_key_required
      const noKey = await handlePlugins(
        new Request(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://control.test",
          },
          body: JSON.stringify({ verdict: "trustworthy" }),
        }),
        url,
        db,
        u(),
        hub,
        undefined,
        false,
      )
      expect(noKey?.status).toBe(400)
      expect(await noKey?.json()).toMatchObject({
        code: "marketplace_key_required",
      })
    } finally {
      db.close()
    }
  })
})
