import { afterEach, expect, test } from "bun:test"
import { openDatabase, type User } from "@open-bot/db"
import { keyVault } from "./key-vault"
import { SHARED_VAULT_SLUGS, type PluginConfiguration } from "@open-bot/plugin-kit"
import appearance from "../../../examples/appearance/open-bot.plugin.json"
import provider from "../../../examples/inference-provider/open-bot.plugin.json"
import { pluginDeliveryPrompt } from "../../../packages/message-sync/plugin-delivery"
import { saveTeamConfig } from "./team"
import { handlePlugins } from "./plugins"
import { EventHub } from "./events"
import { handleConfiguration, type SetupContext } from "./plugin-configuration"
import {
  continueDelivery,
  deliveries,
  deliveryWakeValid,
  openDelivery,
  pauseDeliveryForMessage,
  trackInstall,
} from "./plugin-delivery"
import { clearPluginPageState, pageRestartPending, registerPageTokenForTests } from "./plugin-pages"
import { desktopCheck, snapshot } from "./plugin-configuration-state"
import { requireCreatorConfiguration } from "./plugin-council"
import type { PluginRevision } from "./plugin-revision"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test("authoring rejects structured bindings for exactly the host key catalog", () => {
  expect(keyVault.map((k) => k.id).sort()).toEqual([...SHARED_VAULT_SLUGS].sort())
})

const user: User = {
  id: crypto.randomUUID(),
  email: "test@localhost",
  passwordHash: "",
  role: "user",
  createdAt: 1,
  disabled: false,
  mustChangePassword: false,
}
const id = "stock-tracker",
  session = "ses_creator"
const fixtures: string[] = []
afterEach(() => {
  clearPluginPageState()
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true })
})
function fixture(
  options: {
    key?: string
    binding?: boolean
    owner?: boolean
    structured?: boolean
    theme?: boolean
    provider?: boolean
    twoProviders?: boolean
    pages?: boolean
    caption?: boolean
    zero?: boolean
    unreviewed?: boolean
  } = {},
) {
  const tmp = mkdtempSync(join(tmpdir(), "plugin-delivery-"))
  fixtures.push(tmp)
  const db = openDatabase(join(tmp, "db.sqlite"))
  db.createUser(user)
  const configuration: PluginConfiguration = {
    workflows: [
      {
        id: "boundary",
        settings: options.zero ? [] : ["threshold"],
        vault: options.key ? [options.key] : [],
        checks: ["boundary"],
        inputs: options.structured ? ["columns"] : [],
      },
      { id: "preview", settings: [], vault: [], checks: ["unchanged"] },
    ],
    optionalSettings: options.zero ? [] : ["password"],
    optionalVault: ["unused"],
    bindings: options.binding ? [options.key!] : [],
    inputs: options.structured ? ["columns"] : [],
    cases: [
      { id: "boundary", kind: "tool", field: "flagged", equals: true },
      options.owner
        ? {
            id: "unchanged",
            kind: "owner",
            outcome: "The cancelled preview left the original stock intact.",
          }
        : { id: "unchanged", kind: "tool", field: "rowcount", equals: 2 },
    ],
  }
  if (options.caption) configuration.optionalSettings.push("caption")
  if (options.theme)
    configuration.cases[1] = { id: "unchanged", kind: "appearance", pack: "garden" }
  if (options.provider)
    configuration.cases[1] = { id: "unchanged", kind: "provider", provider: "chat" }
  if (options.twoProviders)
    configuration.cases[0] = { id: "boundary", kind: "provider", provider: "second" }
  const manifest = {
    ...(options.theme ? appearance : options.provider ? provider : {}),
    ...(options.twoProviders
      ? {
          providers: [
            ...provider.providers,
            {
              ...provider.providers[0]!,
              id: "second",
              name: "Second",
              baseUrl: "https://second.example.com/v1",
              auth: { type: "api-key", vault: "second-chat" },
            },
          ],
        }
      : {}),
    ...(options.pages ? { dashboard: { pages: { entry: "server.ts" } } } : {}),
    id,
    name: "Stock",
    version: "1.0.0",
    configuration,
    permissions: {
      vaultRead: options.key && !options.binding ? [options.key] : [],
      vaultCreate: ["unused", ...(options.binding ? [options.key] : [])],
    },
    configs: options.zero
      ? []
      : [
          { key: "threshold", type: "number", min: 0, def: "4" },
          { key: "password", type: "secret", def: "" },
          ...(options.caption ? [{ key: "caption", type: "string", def: "Stock" }] : []),
        ],
  }
  db.createInstalledPlugin({
    id: "row",
    userId: user.id,
    pluginId: id,
    frameRevision: "revision",
    version: "1.0.0",
    manifest: JSON.stringify(manifest),
    readme: null,
    enabled: true,
    applied: JSON.stringify({ configuration: { reviewed: !options.unreviewed } }),
    createdAt: 1,
    updatedAt: 1,
  })
  const run = openDelivery(db, db.installedPlugin(user.id, id)!, session)!
  let syncs = 0
  const ctx: SetupContext = {
    user,
    db,
    hub: new EventHub(async () => null),
    current: () => true,
    live: async (s) => s === session,
    sessionHash: "owner",
    vaultChanged: async () => {},
    sync: async () => {
      syncs++
    },
    desktop: async (s, action) => ({
      ok: true,
      ...(action === "verify"
        ? {
            values: { flagged: options.zero || s.plan.fields[0]?.value === "10", rowcount: 2 },
          }
        : {}),
    }),
  }
  const handle = (body: unknown, owner = false) =>
    handleConfiguration(
      new Request(
        "https://local.test/?session=" + session,
        body
          ? {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }
          : {},
      ),
      owner ? undefined : id,
      ctx,
    )
  const call = async (action: string, data: Record<string, unknown> = {}) =>
    (await handle({ action, ...data })).json()
  const answer = async (request: string, approve: boolean, data: Record<string, unknown> = {}) =>
    (await handle({ session, approve, run: run.id, id: request, ...data }, true)).json()
  return { ctx, db, run, manifest, handle, call, answer, syncs: () => syncs }
}
test("creator rejects legacy even with a low minimum and requires frozen matching documents", () => {
  const { manifest } = fixture()
  const source = { manifest } as unknown as PluginRevision
  expect(() => requireCreatorConfiguration(source)).toThrow("CONFIG.md")
  const old = { manifest: { ...manifest, configuration: undefined } } as unknown as PluginRevision
  if (process.env.OPEN_BOT_PLUGIN_LEGACY_AUTHORING !== "1")
    expect(() => requireCreatorConfiguration(old)).toThrow("CLI workflows")
})
test("atomic settings, compare-and-set, no duplicate sync and independent outcome checks", async () => {
  const { call, syncs, db } = fixture()
  const { revision } = await call("plan")
  expect(await call("verify")).toMatchObject({ state: "failed", code: "outcome_failed" })
  const write = (set: Record<string, unknown>) => call("apply", { revision, patch: { set } })
  expect((await write({ threshold: 10, password: "sensitive" })).code).toBe(
    "protected_or_unknown_setting",
  )
  expect((await write({ threshold: -2 })).code).toBe("invalid_value")
  expect(db.pluginSettings(user.id, id)).toHaveLength(0)
  const saved = await write({ threshold: 10 })
  expect(saved.state).toBe("applied")
  expect((await write({ threshold: 9 })).code).toBe("stale_revision")
  expect(
    (await call("apply", { revision: saved.revision, patch: { set: { threshold: 10 } } })).state,
  ).toBe("unchanged")
  expect(syncs()).toBe(1)
  expect(await call("verify")).toMatchObject({ state: "ready", workflows: ["boundary", "preview"] })
  db.setPluginSetting(user.id, id, "threshold", "11")
  expect(
    (await call("apply", { revision: saved.revision, patch: { clear: ["threshold"] } })).code,
  ).toBe("stale_revision")
  expect((await call("verify")).state).toBe("failed")
  const clear = await call("apply", {
    revision: (await call("plan")).revision,
    patch: { clear: ["threshold"] },
  })
  expect(clear.state).toBe("applied")
  expect((await call("plan")).fields[0].value).toBe("4")
})
test("one corrective patch can fix a preserved value outside its upgraded bounds", async () => {
  const { db, call } = fixture()
  db.setPluginSetting(user.id, id, "threshold", "-1")
  const plan = await call("plan")
  expect(plan.problems).toEqual(["invalid_setting/threshold"])
  expect(plan.next).toBe("correct_invalid_settings")
  expect((await call("verify")).state).toBe("blocked")
  const apply = (patch: unknown) => call("apply", { revision: plan.revision, patch })
  expect((await apply({ set: {} })).code).toBe("correct_invalid_settings")
  expect((await apply({ set: { threshold: -2 } })).code).toBe("invalid_value")
  expect((await apply({ set: { threshold: 10 } })).state).toBe("applied")
  expect((await call("verify")).state).toBe("ready")
})
test("stopping during scalar sync still reloads the committed page configuration", async () => {
  const { db, call, ctx } = fixture({ pages: true })
  ctx.sync = async () => {
    pauseDeliveryForMessage(db, user.id, session, Date.now())
  }
  const plan = await call("plan")
  const result = await call("apply", { revision: plan.revision, patch: { set: { threshold: 10 } } })
  expect(result.code).toBe("stale_run")
  expect(await call("plan")).toMatchObject({ progress: "paused" })
  expect(db.pluginSettings(user.id, id)[0]?.value).toBe("10")
  expect(pageRestartPending(user.id, id)).toBe(true)
  continueDelivery(db, user.id, session)
  expect(db.threadQueue(user.id, session)).toHaveLength(0)
  await call("resume")
  expect((await call("verify")).code).toBe("restart_pending")
})
test("workflow narrowing, unrelated sessions and revoked installations fail closed", async () => {
  const { call, db } = fixture({ zero: true })
  expect((await call("plan", { workflows: ["preview"] })).code).toBe("workflow_change")
  expect((await call("plan", { sessionId: "ses_else" })).code).toBe("wrong_session")
  expect((await call("verify")).state).toBe("ready")
  db.setInstalledPluginEnabled(user.id, id, false)
  expect((await call("verify")).code).toBe("disabled")
  expect((await fixture({ unreviewed: true }).call("verify")).code).toBe("review_required")
})
test("a setting changed while checking invalidates all evidence", async () => {
  const { call, ctx, db } = fixture()
  ctx.desktop = async (_, action) => {
    if (action === "verify") db.setPluginSetting(user.id, id, "threshold", "55")
    return { ok: true, values: { flagged: true, rowcount: 2 } }
  }
  expect((await call("verify")).code).toBe("stale_revision")
})
test("owner denial pauses the run and cannot be replayed", async () => {
  const { call, answer, db } = fixture({ zero: true, owner: true })
  const prompt = await call("verify")
  expect(prompt.state).toBe("pending")
  expect((await call("verify")).request).toBe(prompt.request)
  expect((await answer(prompt.request, false)).state).toBe("paused")
  expect((await answer(prompt.request, true)).code).toBe("stale_request")
  expect((await call("verify")).code).toBe("owner_declined")
  continueDelivery(db, user.id, session)
  expect(db.threadQueue(user.id, session)).toHaveLength(0)
})
for (const key of ["reader-key", "xai", "binding-key"])
  test(
    "protected " + key + " requires one owner receipt, redacts it and resumes once",
    async () => {
      const binding = key === "binding-key"
      const { db, call, answer, handle } = fixture({ key, binding, zero: true })
      expect((await call("plan")).missing).toEqual(["vault/" + key])
      const prompt = await call("request", { input: "vault/" + key, sessionId: session })
      expect(prompt.state).toBe("pending")
      expect((await (await handle(null, true)).json()).card.kind).toBe(
        binding ? "binding" : "vault",
      )
      expect(db.getUserKey(user.id, key)).toBeFalsy()
      const privateValue = "synthetic-value"
      const result = await answer(prompt.request, true, {
        secret: privateValue,
        binding: "north",
        destination: "host",
        permissions: ["read"],
      })
      expect(result.state).toBe("accepted")
      expect(db.getUserKey(user.id, key)?.apiKey).toContain(privateValue)
      expect((await answer(prompt.request, true)).code).toBe("stale_request")
      continueDelivery(db, user.id, session)
      expect(db.threadQueue(user.id, session)).toHaveLength(1)
      expect(JSON.stringify([result, await call("plan"), deliveries(db, user.id)])).not.toContain(
        privateValue,
      )
      expect((await call("verify")).state).toBe("ready")
      expect(db.getUserKey(user.id, "unused")).toBeFalsy()
    },
  )
test("idle coalesces and a new user message invalidates queued work", () => {
  const { db, run } = fixture()
  continueDelivery(db, user.id, session)
  continueDelivery(db, user.id, session)
  const queue = db.threadQueue(user.id, session)
  expect(queue).toHaveLength(1)
  expect(queue[0]?.text).toBe(pluginDeliveryPrompt(id))
  expect(deliveryWakeValid(db, user.id, session, run.id, 1)).toBe(true)
  pauseDeliveryForMessage(db, user.id, session, Date.now())
  expect(deliveryWakeValid(db, user.id, session, run.id, 1)).toBe(false)
})
test("structured changes check both version tokens, plan, write once and inspect again", async () => {
  const { ctx, call } = fixture({ zero: true, structured: true })
  let version = 0
  ctx.desktop = async (_, action) => {
    if (action === "apply") version++
    return {
      ok: true,
      configured: version ? ["columns"] : [],
      revision: String(version),
      changed: !version,
      values: { flagged: true, rowcount: 2 },
    }
  }
  const saved = await call("inspect")
  const patch = { inputs: { columns: ["price", "qty"] }, toolRevision: saved.toolRevision }
  const apply = () => call("apply", { patch, revision: saved.revision })
  expect((await apply()).state).toBe("applied")
  expect((await apply()).code).toBe("stale_tool_revision")
  patch.toolRevision = (await call("inspect")).toolRevision
  expect((await apply()).state).toBe("unchanged")
  expect(version).toBe(1)
  expect((await call("verify")).state).toBe("ready")
})
for (const stop of [true, false])
  test(
    stop
      ? "a stop during structured apply invalidates the late callback and wake"
      : "inspect reconciles a lost structured response before owner verification without replay",
    async () => {
      const { ctx, call, answer, db } = fixture({ structured: true, zero: true, owner: true })
      let writes = 0
      ctx.desktop = async (_, action) => {
        if (action === "apply") {
          writes++
          expect((await call("inspect")).code).toBe("write_in_progress")
          if (stop) pauseDeliveryForMessage(db, user.id, session, Date.now())
          else throw Error("response lost after commit")
        }
        return {
          ok: true,
          revision: String(writes),
          configured: writes ? ["columns"] : [],
          changed: !writes,
          values: { flagged: true },
        }
      }
      const initial = await call("inspect")
      const apply = () =>
        call("apply", {
          revision: initial.revision,
          patch: { toolRevision: initial.toolRevision, inputs: { columns: ["price"] } },
        })
      const result = await apply()
      expect(result.state).toBe("blocked")
      continueDelivery(db, user.id, session)
      expect(db.threadQueue(user.id, session)).toHaveLength(0)
      if (stop) {
        expect(result.code).toBe("stale_run")
        expect(await call("plan")).toMatchObject({
          progress: "paused",
          code: "inspect_before_retry",
        })
        expect((await call("resume")).next).toBe("inspect")
      }
      expect((await apply()).code).toBe("inspect_before_retry")
      expect((await call("verify")).next).toBe("inspect")
      expect(await call("inspect")).toMatchObject({ state: "inspected", configured: ["columns"] })
      expect((await apply()).code).toBe("stale_tool_revision")
      const card = await call("verify")
      expect(card.state).toBe("pending")
      expect((await answer(card.request, true)).state).toBe("accepted")
      expect((await call("verify")).state).toBe("ready")
      expect(writes).toBe(1)
    },
  )

test("CLI reads JSON on stdin and exits 0 only after live verification", async () => {
  const { ctx } = fixture()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => handleConfiguration(req, id, ctx),
  })
  try {
    const cli = async (verb: string, args: string[], patch?: string) => {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "../../../scripts/plugin-configure.ts"),
          verb,
          id,
          ...args,
          "--json",
        ],
        {
          env: { OPEN_BOT_LLM_TOKEN: "synthetic", OPEN_BOT_CONTROL_URL: server.url.origin },
          stdin: patch ? Buffer.from(patch) : "ignore",
          stdout: "pipe",
          stderr: "inherit",
        },
      )
      return { exit: await child.exited, result: await new Response(child.stdout).json() }
    }
    expect((await cli("verify", [])).exit).toBe(1)
    const plan = await cli("configure", ["--plan"])
    const saved = await cli(
      "configure",
      ["--apply", "--if-current", plan.result.revision, "--stdin"],
      '{"set":{"threshold":10}}',
    )
    expect(saved.result.state).toBe("applied")
    expect((await cli("verify", [])).exit).toBe(0)
    await cli("configure", ["--pause"])
    expect((await cli("verify", [])).exit).toBe(2)
  } finally {
    server.stop(true)
  }
})

test.skipIf(!process.env.TEST_CONFIGURATION_IMAGE)(
  "real desktop reads the saved threshold across restart and refuses a replaced check",
  async () => {
    const { docker } = await import("./shell")
    const { names } = await import("./env")
    const { syncPluginTools } = await import("./docker")
    const { createHash } = await import("node:crypto")
    const { ctx, db, call, handle } = fixture()
    const container = names(user.id).opencode
    const tool = `#!/usr/local/bin/bun
const {settings}=await Bun.file(process.env.HOME+"/.config/open-bot/plugin-stock-tracker.json").json()
const flag=n=>n<=Number(settings.threshold)
const rows=[10,11]
const preview=rows.slice()
preview.pop()
console.log(JSON.stringify({flagged:flag(10)&&!flag(11),rowcount:rows.length,unexpected:"redact-me"}))`
    const created = (
      await docker([
        "run",
        "-d",
        "--rm",
        "--pull=never",
        "--network",
        "none",
        "--name",
        container,
        "--entrypoint",
        "/bin/sleep",
        process.env.TEST_CONFIGURATION_IMAGE!,
        "300",
      ])
    ).trim()
    try {
      await docker([
        "cp",
        join(import.meta.dir, "../../../images/opencode/plugin-verify.ts"),
        created + ":/opt/open-bot/plugin-verify.ts",
      ])
      await syncPluginTools(user.id, id, [{ name: "config", content: tool, exec: true }])
      const installed = db.installedPlugin(user.id, id)!
      db.setInstalledPluginApplied(user.id, id, {
        ...installed.applied,
        configuration: {
          reviewed: true,
          toolDigest: createHash("sha256").update(tool).digest("hex"),
        },
      })
      delete ctx.desktop
      delete ctx.sync
      const plan = await call("plan")
      const result = await call("apply", {
        revision: plan.revision,
        patch: { set: { threshold: 10 } },
      })
      expect(result.state).toBe("applied")
      const first = await call("verify")
      expect(first).toMatchObject({ state: "ready" })
      expect(JSON.stringify(first)).not.toContain("redact-me")
      await docker(["restart", "--time", "1", created])
      expect((await call("verify")).state).toBe("ready")
      await docker([
        "exec",
        created,
        "rm",
        "/home/agent/.config/open-bot/plugin-stock-tracker.json",
      ])
      expect((await call("verify")).state).toBe("ready")
      await syncPluginTools(user.id, id, [
        { name: "config", content: tool + "\n// changed", exec: true },
      ])
      expect((await call("verify")).code).toBe("check_failed")
      expect(await call("plan")).toMatchObject({ progress: "failed", code: "check_failed" })
      expect((await (await handle(null, true)).json()).progress[0]).toMatchObject({
        state: "failed",
        code: "check_failed",
      })
      continueDelivery(db, user.id, session)
      expect(db.threadQueue(user.id, session)).toHaveLength(1)

      // A missing inventory cannot prove that a reset cleared the last input.
      const structured = snapshot(db, user, id)
      structured.c = { ...structured.c, inputs: ["columns"] }
      for (const configured of [undefined, "columns", ["other"], ["columns", "columns"], []]) {
        const content =
          "#!/usr/local/bin/bun\nconsole.log(JSON.stringify(" +
          JSON.stringify({ revision: "2", configured }) +
          "))"
        await syncPluginTools(user.id, id, [{ name: "config", content, exec: true }])
        structured.row.applied.configuration = {
          reviewed: true,
          toolDigest: createHash("sha256").update(content).digest("hex"),
        }
        if (Array.isArray(configured) && configured.length === 0)
          expect(await desktopCheck(structured, "inspect")).toMatchObject({
            ok: true,
            configured: [],
          })
        else
          await expect(desktopCheck(structured, "inspect")).rejects.toMatchObject({
            code: "check_failed",
          })
      }
    } finally {
      await docker(["rm", "-f", created])
    }
  },
  60000,
)

test("a pack-enforced threshold is consistent in the CLI and dashboard and leaves personal fields editable", async () => {
  const { db, call, ctx } = fixture({ caption: true })
  db.setPluginSetting(user.id, id, "threshold", "4")
  db.setPluginSetting(user.id, id, "password", "private-value")
  saveTeamConfig(db, { mode: "team" })
  const content = {
    name: "Stock",
    description: "",
    dependencies: [],
    priority: 0,
    personas: [],
    plugins: [{ id, version: "1.0.0" }],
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
  db.setSetting(
    "pack_plugin:" + user.id + ":" + id,
    JSON.stringify({ settings: { threshold: { mode: "enforced", value: "10" } } }),
  )
  const plan = await call("plan")
  expect(plan.fields[0]).toMatchObject({ value: "10", locked: true })
  const url = new URL("https://test.local/api/plugins/installed?preview=1")
  const listing = await handlePlugins(new Request(url), url, db, user, ctx.hub)
  const item = (await listing!.json()).plugins[0]
  expect(item.settings).toEqual({ threshold: "10", caption: "Stock" })
  expect(item.lockedSettings).toEqual(["threshold"])
  expect(JSON.stringify(item)).not.toContain("private-value")
  for (const patch of [{ clear: ["threshold"] }, { set: { threshold: 9 } }])
    expect((await call("apply", { revision: plan.revision, patch })).code).toBe(
      "protected_or_unknown_setting",
    )
  const save = async (settings: Record<string, string>) => {
    const path = new URL("https://test.local/api/plugins/installed/" + id + "/settings")
    const req = new Request(path, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings, revision: item.settingsVersion }),
    })
    return (await handlePlugins(req, path, db, user, ctx.hub))!
  }
  expect((await save({ threshold: "12" })).status).toBe(409)
  const saved = await save({ caption: "My stock" })
  expect(saved.status).toBe(200)
  expect((await saved.json()).settings).toEqual({ caption: "My stock", threshold: "10" })
  expect(db.pluginSettings(user.id, id).find((s) => s.key === "threshold")?.value).toBe("4")
})
test("stalled wakes stop with an explicit blocker and incomplete installs never wake", () => {
  const { db, run } = fixture()
  continueDelivery(db, user.id, session)
  db.deleteThreadQueueItem(user.id, db.threadQueueHeadId(user.id, session)!)
  continueDelivery(db, user.id, session)
  expect(deliveries(db, user.id)[0]?.code).toBe("no_progress")
  openDelivery(db, db.installedPlugin(user.id, run.plugin)!, run.session, "missing-receipt")
  continueDelivery(db, user.id, session)
  expect(db.threadQueue(user.id, session)).toHaveLength(0)
})
test("owner observation must match the account, current request, live inputs and expiry", async () => {
  const { call, db, answer } = fixture({ owner: true })
  db.setPluginSetting(user.id, id, "threshold", "10")
  const card = await call("verify")
  db.setPluginSetting(user.id, id, "threshold", "11")
  expect((await answer(card.request, true)).code).toBe("stale_request")
  expect((await call("verify")).state).toBe("blocked")
  await call("resume")
  db.setPluginSetting(user.id, id, "threshold", "10")
  const next = await call("verify")
  expect((await answer(next.request, true)).state).toBe("accepted")
  expect((await call("verify")).state).toBe("ready")
  db.setPluginSetting(user.id, id, "threshold", "11")
  expect((await call("verify")).state).toBe("failed")
})
test("a candidate theme is only applied by the owner and checked on readback", async () => {
  const { call, answer } = fixture({ theme: true, zero: true })
  const card = await call("verify")
  expect(card.state).toBe("pending")
  expect((await answer(card.request, true)).state).toBe("accepted")
  expect((await call("verify")).state).toBe("ready")
})
test("authorize the provider before running a dependent tool, then require its actual result", async () => {
  const { call, answer, ctx } = fixture({ provider: true, zero: true, structured: true })
  let attempts = 0
  let passing = false
  ctx.providerRequest = async () =>
    Response.json({ choices: [{ message: { content: "ok" } }] }).body!
  ctx.providerSync = async () => {}
  ctx.desktop = async (s, action) => {
    if (action === "verify") {
      attempts++
      expect(s.providers.get("unchanged")?.active).toBe(true)
    }
    return { ok: true, revision: "1", configured: ["columns"], values: { flagged: passing } }
  }
  const request = await call("verify")
  expect(request.input).toBe("check/unchanged")
  expect(attempts).toBe(0)
  expect((await answer(request.request, true, { secret: "example-key" })).state).toBe("accepted")
  expect((await call("verify")).state).toBe("failed")
  passing = true
  expect((await call("verify")).state).toBe("ready")
  expect(attempts).toBe(2)
})
test("a provider requires actual live inference with explicit owner consent", async () => {
  const { call, answer, ctx } = fixture({ provider: true, zero: true })
  let probes = 0
  ctx.providerRequest = async (_base, key, _body, _probe, current) => {
    expect(current()).toBe(true)
    expect(key).toBe("fixture-key")
    probes++
    return Response.json({ choices: [{ message: { content: "confirmed" } }] }).body!
  }
  ctx.providerSync = async () => {}
  const card = await call("verify")
  expect(card.state).toBe("pending")
  expect(probes).toBe(0)
  expect((await answer(card.request, true, { secret: "fixture-key" })).state).toBe("accepted")
  expect(probes).toBe(1)
  expect((await call("verify")).state).toBe("ready")
  expect(probes).toBe(1)
})

test("activating a second provider preserves only unaffected probe receipts", async () => {
  const { call, answer, ctx, db } = fixture({ provider: true, twoProviders: true, zero: true })
  const probes: string[] = []
  ctx.providerRequest = async (base) => {
    probes.push(String(base))
    return Response.json({ choices: [{ message: { content: "confirmed" } }] }).body!
  }
  ctx.providerSync = async () => {}
  for (const check of ["boundary", "unchanged"]) {
    const card = await call("verify")
    expect(card.input).toBe("check/" + check)
    expect((await answer(card.request, true, { secret: "fixture-key" })).state).toBe("accepted")
  }
  expect((await call("verify")).state).toBe("ready")
  expect(probes).toHaveLength(2)
  expect(new Set(probes).size).toBe(2)
  const grant = db.getUserKeys(user.id).find((k) => k.baseUrl.includes("second.example.com"))!
  db.clearUserKey(user.id, grant.slug)
  const repair = await call("verify")
  expect(repair.input).toBe("check/boundary")
  expect((await answer(repair.request, true, { secret: "new-key" })).state).toBe("accepted")
  expect((await call("verify")).state).toBe("ready")
  expect(probes).toHaveLength(3)
})
test("a stop while the owner probe is running cannot revive the run", async () => {
  const { call, answer, ctx, db } = fixture({ provider: true, zero: true })
  ctx.providerRequest = async () => {
    pauseDeliveryForMessage(db, user.id, session, Date.now())
    return Response.json({ choices: [{ message: { content: "confirmed" } }] }).body!
  }
  ctx.providerSync = async () => {}
  const card = await call("verify")
  await answer(card.request, true, { secret: "fixture-key" })
  expect(await call("plan")).toMatchObject({ progress: "paused", code: "check_receipt" })
  expect((await answer(card.request, true)).code).toBe("stale_request")
  continueDelivery(db, user.id, session)
  expect(db.threadQueue(user.id, session)).toHaveLength(0)
})

test("idle after an in-turn apply replaces the obsolete install wake exactly once", async () => {
  const { db, run, call } = fixture()
  continueDelivery(db, user.id, session)
  const old = db.threadQueueHeadId(user.id, session)
  expect(old).toBeTruthy()
  const { revision } = await call("plan")
  expect((await call("apply", { revision, patch: { set: { threshold: 10 } } })).state).toBe(
    "applied",
  )
  continueDelivery(db, user.id, session)
  continueDelivery(db, user.id, session)
  const rows = db.threadQueue(user.id, session)
  expect(rows).toHaveLength(1)
  expect(rows[0]?.id).not.toBe(old)
  expect(JSON.parse(rows[0]!.meta!)).toMatchObject({ kind: "plugin", subject: run.id, step: 2 })
  expect(deliveryWakeValid(db, user.id, session, run.id, 2)).toBe(true)
})
test("a second plugin in a chat cannot drop a pending owner card or narrow the first workflow", async () => {
  const { db, run, call, answer, handle, manifest, ctx } = fixture({ zero: true, owner: true })
  const first = await call("verify")
  db.createInstalledPlugin({
    id: "other",
    userId: user.id,
    pluginId: "other",
    version: "1.0.0",
    frameRevision: "different",
    enabled: true,
    manifest: JSON.stringify({ ...manifest, id: "other", permissions: {} }),
    applied: '{"configuration":{"reviewed":true}}',
    readme: null,
    createdAt: 1,
    updatedAt: 1,
  })
  openDelivery(db, db.installedPlugin(user.id, "other")!, session)
  expect(deliveries(db, user.id)).toHaveLength(2)
  const check = new Request("https://test.local/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "verify" }),
  })
  const second = await (await handleConfiguration(check, "other", ctx)).json()
  expect(second.state).toBe("pending")
  db.setInstalledPluginEnabled(user.id, "other", false)
  expect((await answer(second.request, true, { run: second.run })).state).toBe("blocked")
  expect((await (await handle(null, true)).json()).card.run).toBe(run.id)
  expect((await call("plan", { workflows: ["preview"] })).code).toBe("workflow_change")
  expect((await answer(first.request, true)).state).toBe("accepted")
  expect((await call("verify")).state).toBe("ready")
})

test("a stop while installation is pending suppresses the late receipt", () => {
  const { db } = fixture()
  using intent = trackInstall(db, user.id)
  pauseDeliveryForMessage(db, user.id, session, Date.now())
  const run = openDelivery(
    db,
    db.installedPlugin(user.id, id)!,
    session,
    undefined,
    undefined,
    intent.stopped(session),
  )
  expect(run?.code).toBe("interrupted_install")
  continueDelivery(db, user.id, session)
  expect(db.threadQueue(user.id, session)).toHaveLength(0)
})

test("a failed case remains visible in a passive host status read", async () => {
  const { call, handle, ctx } = fixture()
  expect((await call("verify")).state).toBe("failed")
  ctx.desktop = async () => {
    throw Error("passive GET must not run the plugin")
  }
  const status = await (await handle(null, true)).json()
  expect(status).toMatchObject({
    card: null,
    progress: [{ state: "failed", code: "outcome_failed", plugin: id, failures: ["boundary"] }],
  })
})

for (const reason of ["provider_sync_pending", "provider_test_failed"])
  test(reason + " consumes the card and needs new consent", async () => {
    const { call, answer, ctx, handle } = fixture({ provider: true, zero: true })
    let failing = true
    let syncs = 0
    ctx.providerRequest = async () =>
      Response.json(failing ? { error: "denied" } : { choices: [{ message: { content: "ok" } }] })
        .body!
    ctx.providerSync = async () => {
      syncs++
      if (failing && reason === "provider_sync_pending") throw Error("offline")
    }
    const card = await call("verify")
    expect((await answer(card.request, true, { secret: "fixture-key" })).code).toBe(reason)
    expect((await call("verify")).state).toBe("blocked")
    expect((await (await handle(null, true)).json()).card).toBeNull()
    expect(await call("plan")).toMatchObject({ next: "resume", progress: "blocked", code: reason })
    expect((await answer(card.request, true)).code).toBe("stale_request")
    if (reason === "provider_sync_pending") {
      await call("resume")
      const pending = await call("verify")
      expect((await answer(pending.request, true)).code).toBe("provider_sync_pending")
      expect(syncs).toBe(2)
      expect((await call("verify")).state).toBe("blocked")
    }
    failing = false
    await call("resume")
    const retry = await call("verify")
    expect(retry.state).toBe("pending")
    expect(retry.request).not.toBe(card.request)
    expect((await answer(retry.request, true, { secret: "other-key" })).state).toBe("accepted")
    if (reason === "provider_sync_pending") expect(syncs).toBe(3)
    expect((await call("verify")).state).toBe("ready")
  })

test("Cloudflare private setup validates required metadata and never returns the value", async () => {
  const { call, answer, db, handle } = fixture({ key: "cloudflare", zero: true })
  const request = (await call("request", { input: "vault/cloudflare", sessionId: session })).request
  const { card } = await (await handle(null, true)).json()
  expect(
    card.fields.some((f: { id: string; required: boolean }) => f.id === "accountId" && f.required),
  ).toBe(true)
  expect((await answer(request, true, { secret: "private-test" })).code).toBe("invalid_key_field")
  expect(db.getUserKey(user.id, "cloudflare")).toBeFalsy()
  expect(
    (await answer(request, true, { secret: "private-test", accountId: "test-account" })).state,
  ).toBe("accepted")
  expect(db.getUserKey(user.id, "cloudflare")?.accountId).toBe("test-account")
  expect(JSON.stringify(await call("plan"))).not.toContain("private-test")
})

test("structured input changes invalidate the owner request and previously checked evidence", async () => {
  const { call, ctx, answer } = fixture({ zero: true, structured: true, owner: true })
  let version = "1"
  ctx.desktop = async () => ({
    ok: true,
    values: { flagged: true },
    configured: ["columns"],
    revision: version,
  })
  const card = await call("verify")
  expect(card.state).toBe("pending")
  version = "2"
  expect((await answer(card.request, true)).code).toBe("stale_tool_revision")
  await call("resume")
  const next = await call("verify")
  expect((await answer(next.request, true)).state).toBe("accepted")
  expect((await call("verify")).state).toBe("ready")
  version = "3"
  expect((await call("verify")).state).toBe("pending")
})

test("an invalid secret leaves the same private card usable", async () => {
  const { call, answer, handle } = fixture()
  const pending = await call("request", { sessionId: session, input: "config/password" })
  expect((await answer(pending.request, true, { secret: "x".repeat(2001) })).code).toBe(
    "invalid_secret",
  )
  expect((await (await handle(null, true)).json()).card.id).toBe(pending.request)
  expect((await answer(pending.request, true, { secret: "test" })).state).toBe("accepted")
})
test("a missed desktop check invalidates previous success without overwriting a newer pause", async () => {
  const { ctx, call, handle } = fixture({ zero: true })
  expect((await call("verify")).state).toBe("ready")
  ctx.desktop = async () => {
    throw Error("not running")
  }
  expect((await call("verify")).state).toBe("blocked")
  expect((await (await handle(null, true)).json()).progress[0].state).toBe("blocked")
  ctx.desktop = async () => {
    await call("pause")
    throw Error("late")
  }
  await call("verify")
  expect((await call("plan")).progress).toBe("paused")
})
test("a required key stays actionable while a previous setting restarts the page", async () => {
  const { call, answer, db, handle } = fixture({ key: "reader-key", pages: true })
  const { revision } = await call("plan")
  expect((await call("apply", { revision, patch: { set: { threshold: 10 } } })).state).toBe(
    "applied",
  )
  expect(pageRestartPending(user.id, id)).toBe(true)
  const card = await call("request", { input: "vault/reader-key", sessionId: session })
  expect(card.state).toBe("pending")
  registerPageTokenForTests(user.id, id, "reloaded")
  expect((await call("plan")).progress).toBe("pending")
  expect((await (await handle(null, true)).json()).card.id).toBe(card.request)
  expect((await answer(card.request, true, { secret: "synthetic-key" })).state).toBe("accepted")
  expect(db.getUserKey(user.id, "reader-key")?.apiKey).toBe("synthetic-key")
  expect((await call("verify")).code).toBe("restart_pending")
})
test("page generation changes invalidate outcome confirmation and settings changes invalidate private entry", async () => {
  const { call, answer, db } = fixture({ key: "reader-key", pages: true })
  const card = await call("request", { input: "vault/reader-key", sessionId: session })
  db.setPluginSetting(user.id, id, "threshold", "10")
  expect((await answer(card.request, true, { secret: "synthetic-key" })).code).toBe("stale_request")
  expect(db.getUserKey(user.id, "reader-key")).toBeNull()
  const proof = fixture({ zero: true, owner: true })
  const outcome = await proof.call("verify")
  registerPageTokenForTests(user.id, id, "new-page")
  expect((await proof.answer(outcome.request, true)).code).toBe("stale_request")
})
test("protected vault approval waits for the page server to reload its new credential", async () => {
  const { call, answer } = fixture({ zero: true, key: "reader-key", pages: true })
  const request = await call("request", { input: "vault/reader-key", sessionId: session })
  expect((await answer(request.request, true, { secret: "fixture-key" })).state).toBe("accepted")
  expect(await call("verify")).toMatchObject({ state: "pending", code: "restart_pending" })
})
