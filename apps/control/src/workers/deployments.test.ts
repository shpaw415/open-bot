import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, pauseWorkerSnapshot } from "@open-bot/db"
import { parsePluginManifest } from "@open-bot/plugin-kit"
import * as docker from "../docker"
import { installReceipt } from "../plugin-install-receipts"
import { reviewKey } from "../plugin-review-state"
import {
  reapplyPluginConfig,
  reapplyPluginSetup,
  setPluginEnabled,
} from "../plugins-apply"
import { deploymentService } from "./deployments"
import { digest } from "./placement"
import { buildBundle, captureWorker } from "./stage"

const image = process.env.TEST_WORKER_IMAGE ?? `sha256:${"1".repeat(64)}`
function required<T>(value: T | undefined | null): T {
  if (value == null) throw Error("missing test fixture")
  return value
}
const user = "alice"
const signal = new AbortController().signal
const input = { id: "sample", amount: 2 }
function fixture(db: Db, kind = "intake", code?: string) {
  const root = `${import.meta.dir}/../../../../examples/workers/${kind}`
  const raw = readFileSync(`${root}/open-bot.plugin.json`, "utf8")
  const parsed = parsePluginManifest(raw, "author")
  if (!parsed.ok) throw Error("Bad test fixture")
  const manifest = parsed.manifest
  const source = code ?? readFileSync(`${root}/worker.ts`, "utf8")
  const path = `/home/agent/plugins-create/${manifest.id}`
  const files = [
    ["open-bot.plugin.json", digest(raw)],
    ["worker.ts", digest(source)],
  ]
  const revision = digest(JSON.stringify(files))
  const council = `review-${kind}`
  const reviews = JSON.parse(db.getSetting(reviewKey(user)) ?? "[]")
  db.setSetting(
    reviewKey(user),
    JSON.stringify([
      ...reviews.filter((r: { path: string }) => r.path !== path),
      { path, councilId: council, approvedAt: 1, revision },
    ]),
  )
  const snapshot = {
    user,
    path,
    council,
    approvedAt: 1,
    revision,
    manifest,
    source,
  }
  const bundle = buildBundle(snapshot, image)
  function stage() {
    const plugin = manifest.id
    const parent = db.installedPlugin(user, plugin)?.frameRevision ?? null
    return {
      user,
      plugin,
      ...db.workers.stage(user, plugin, parent, bundle.payload),
      ownerConfirmed: true as const,
    }
  }
  return { snapshot, stage, raw, files }
}
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ob-deploy-"))
  const path = join(dir, "live.sqlite")
  const db = openDatabase(path)
  db.createUser({
    id: user,
    role: "admin",
    email: "test@invalid",
    passwordHash: "-",
    disabled: false,
    mustChangePassword: false,
    createdAt: 1,
  })
  const service = deploymentService(
    db,
    image,
    `deployment-${crypto.randomUUID()}`,
  )
  return {
    path,
    dir,
    db,
    service,
    async close() {
      await service.shutdown()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test("promotion is atomic, bound to one staged copy and survives lost replies", async () => {
  const { db, service, close } = setup()
  try {
    const f = fixture(db)
    const decision = f.stage()
    const { plugin } = decision
    await expect(
      service.activate({ ...decision, digest: "other" }),
    ).rejects.toThrow()
    expect(db.installedPlugin(user, plugin)).toBeNull()
    const first = await service.activate(decision)
    const revision = required(first.frameRevision)
    expect(first.manifest.files).toBeUndefined()
    expect(first.localPath).toBeNull()
    expect(first.applied.tools).toEqual([])
    expect(db.workers.deployment(first.id)?.revision).toBe(revision)
    await expect(service.activate(decision)).rejects.toThrow()
    const next = f.stage()
    const promote = spyOn(db.workers, "promote").mockImplementation(() => {
      throw Error("interrupted")
    })
    try {
      await expect(service.activate(next)).rejects.toThrow("interrupted")
    } finally {
      promote.mockRestore()
    }
    expect(db.installedPlugin(user, plugin)?.frameRevision).toBe(revision)
    expect(db.workers.deployment(first.id)?.bundleId).toBe(decision.id)
    expect(db.workers.bundle(user, plugin, "staged")?.id).toBe(next.id)
    const op = crypto.randomUUID()
    service.install(op, next)
    for (let i = 0; i < 50 && installReceipt(db, user, op).status === 202; i++)
      await Bun.sleep(5)
    expect((await installReceipt(db, user, op).json()).operation.state).toBe(
      "completed",
    )
    const replacement = required(db.installedPlugin(user, plugin))
    expect(replacement.id).toBe(first.id)
    expect(replacement.frameRevision).not.toBe(revision)
    expect(db.workers.bundle(user, plugin, "previous")?.id).toBe(decision.id)
    service.install(op, next)
    expect(db.installedPlugin(user, plugin)?.frameRevision).toBe(
      replacement.frameRevision,
    )
    await expect(service.disable({ user, plugin, revision })).rejects.toThrow()
  } finally {
    await close()
  }
})

test("rotation, provider change, disable, restore and account cleanup fence old authority", async () => {
  const { db, service, close, dir, path } = setup()
  const raw = new Database(path)
  try {
    const a = fixture(db).stage(),
      b = fixture(db, "ledger").stage()
    const first = await service.activate(a),
      second = await service.activate(b)
    const bind = {
      user,
      plugin: a.plugin,
      revision: required(first.frameRevision),
    }
    const revision = await service.rotate(bind, digest("endpoint"))
    expect(() => service.placementKey([bind])).toThrow()
    expect(db.workers.deployment(first.id)?.endpointDigest).toBe(
      digest("endpoint"),
    )
    raw.run("INSERT INTO worker_grants VALUES(?,?,?,?,?,?)", [
      first.id,
      revision,
      second.id,
      required(second.frameRevision),
      "LEDGER",
      "record",
    ])
    const disabled = await service.disable({
      user,
      plugin: b.plugin,
      revision: required(second.frameRevision),
    })
    expect(raw.query("SELECT * FROM worker_grants").get()).toBeNull()
    expect(db.workers.deployment(second.id)?.authority).toBeNull()
    await expect(service.resume(b)).rejects.toThrow()
    const resumed = await service.resume({
      ...b,
      parent: required(disabled?.frameRevision),
    })
    expect(resumed.id).toBe(second.id)
    expect(resumed.frameRevision).not.toBe(second.frameRevision)
    const copy = join(dir, "backup.sqlite")
    raw.run("VACUUM INTO ?", [copy])
    pauseWorkerSnapshot(copy)
    const restored = openDatabase(copy)
    try {
      restored.workers.recover()
      expect(restored.installedPlugin(user, a.plugin)?.enabled).toBe(false)
      expect(restored.workers.deployment(first.id)?.endpointDigest).toBeNull()
      expect(restored.workers.deployment(first.id)?.authority).toBeNull()
      expect(restored.workers.bundle(user, a.plugin, "active")?.digest).toBe(
        a.digest,
      )
    } finally {
      restored.close()
    }
    expect(db.installedPlugin(user, a.plugin)?.enabled).toBe(true)
    await service.remove({
      user,
      plugin: b.plugin,
      revision: required(resumed.frameRevision),
    })
    expect(db.workers.bundle(user, b.plugin, "active")).toBeNull()
    db.resetDesktopState(user)
    expect(db.installedPlugin(user, a.plugin)?.enabled).toBe(false)
    db.deleteUser(user)
    expect(raw.query("SELECT * FROM worker_bundles").get()).toBeNull()
    expect(raw.query("SELECT * FROM worker_deployments").get()).toBeNull()
  } finally {
    raw.close()
    await close()
  }
})

test("reject over-quota staging, stale approvals and corrupted active bytes", async () => {
  const { db, service, close, path } = setup()
  const raw = new Database(path)
  try {
    const f = fixture(db)
    const first = f.stage()
    const { plugin } = first
    expect(() =>
      db.workers.stage(user, plugin, null, "x".repeat(8 * 1024 ** 2 + 1)),
    ).toThrow("quota")
    expect(db.workers.bundle(user, plugin, "staged")?.id).toBe(first.id)
    const row = await service.activate(first)
    const pending = f.stage()
    db.workers.recover(Date.now() + 86400001)
    expect(db.workers.bundle(user, plugin, "staged")).toBeNull()
    await expect(service.activate(pending)).rejects.toThrow()
    raw.run("UPDATE worker_bundles SET payload='invalid'")
    const binding = { user, plugin, revision: required(row.frameRevision) }
    expect(() => service.placementKey([binding])).toThrow()
    db.workers.recover()
    expect(db.installedPlugin(user, plugin)?.enabled).toBe(false)
    expect(db.workers.deployment(row.id)?.authority).toBeNull()
  } finally {
    raw.close()
    await close()
  }
})

async function capture(db: Db, code?: string) {
  const { snapshot, raw, files } = fixture(db, "intake", code)
  const running = spyOn(docker, "isRunning").mockResolvedValue(true)
  const exec = spyOn(docker, "opencodeExec").mockImplementation(
    async (_, args) => {
      const value = required(args.at(-1))
      const answer = (stdout: string, code = 0) => ({
        stdout,
        stderr: "",
        code,
      })
      if (args[0] === "realpath") return answer(value)
      if (args[0] === "stat")
        return value.endsWith("README.md") ? answer("", 1) : answer("100")
      if (args[0] === "cat")
        return answer(value.endsWith("worker.ts") ? snapshot.source : raw)
      if (args[0] === "python3")
        return answer(
          JSON.stringify([
            files,
            "/home/agent/.open-bot/reviewed-plugins/tmpABC",
            raw,
          ]),
        )
      if (args[0] === "rm") return answer("")
      throw Error("Unexpected desktop action")
    },
  )
  try {
    return await captureWorker(db, user, snapshot.path, snapshot.council)
  } finally {
    exec.mockRestore()
    running.mockRestore()
  }
}

test("reviewed snapshots reject source substitution, type failures and mismatched approvals before launch", async () => {
  const { db, service, close } = setup()
  try {
    const snapshot = await capture(
      db,
      'export default function bad(){const x:number="wrong";return x}',
    )
    const built = buildBundle(snapshot, image)
    await expect(service.stage(snapshot, "incorrect", input)).rejects.toThrow()
    await expect(service.stage(snapshot, built.digest, input)).rejects.toThrow(
      "type check",
    )
    snapshot.source = "export default function bad(){return 1}"
    await expect(
      service.stage(snapshot, buildBundle(snapshot, image).digest, input),
    ).rejects.toThrow()
  } finally {
    await close()
  }
})

test.skipIf(process.env.TEST_WORKER_DOCKER !== "1")(
  "offline probe, cold restart and fresh approval without desktop access",
  async () => {
    const { db, path, close, service: author } = setup()
    try {
      const snapshot = await capture(db)
      const spy = spyOn(docker, "opencodeExec").mockRejectedValue(
        Error("desktop asleep"),
      )
      try {
        const staged = await author.stage(
          snapshot,
          buildBundle(snapshot, image).digest,
          input,
        )
        const other = openDatabase(path)
        const service = deploymentService(
          other,
          image,
          `reopen-${crypto.randomUUID()}`,
        )
        try {
          other.workers.recover()
          const plugin = snapshot.manifest.id
          const row = await service.activate({
            ...staged,
            user,
            plugin,
            ownerConfirmed: true,
          })
          const binding = {
            user,
            plugin,
            revision: required(row.frameRevision),
          }
          const group = service.connect(
            [binding],
            service.placementKey([binding]),
          )
          expect(await group.invoke(plugin, input, signal)).toEqual({
            binding: "LEDGER",
            operation: "record",
            input,
          })
          await reapplyPluginSetup(other, user)
          const owner = required(other.userById(user))
          await reapplyPluginConfig(other, owner, row)
          await expect(
            setPluginEnabled(other, owner, row, false),
          ).rejects.toThrow("disabled")
          await service.disable(binding)
          await expect(group.invoke(plugin, input, signal)).rejects.toThrow()
          expect(spy).not.toHaveBeenCalled()
        } finally {
          await service.shutdown()
          other.close()
        }
      } finally {
        spy.mockRestore()
      }
    } finally {
      await close()
    }
  },
  30000,
)

test("a legacy replacement owns the desktop payload, even after recovery", async () => {
  const { db, service, close } = setup()
  try {
    const f = fixture(db)
    const decision = f.stage()
    const row = await service.activate(decision)
    const next = f.stage()
    const { plugin } = decision
    db.updateInstalledPlugin(user, plugin, {
      version: "2.0.0",
      manifest: JSON.stringify({ id: plugin, files: [{ name: "desktop" }] }),
      readme: null,
      source: "marketplace",
    })
    db.workers.recover()
    expect(db.workers.deployment(row.id)).toBeNull()
    expect(db.workers.bundle(user, plugin, "active")).toBeNull()
    expect(db.installedPlugin(user, plugin)?.enabled).toBe(true)
    await expect(service.activate(next)).rejects.toThrow()
    await expect(service.activate(f.stage())).rejects.toThrow()
  } finally {
    await close()
  }
})

test("pausing twice fences stale decisions and keeps the last closed review independent of the rolling history", async () => {
  const { db, service, close } = setup()
  try {
    const decision = fixture(db).stage()
    const row = await service.activate(decision)
    const { plugin } = decision
    const disabled = await service.disable({
      user,
      plugin,
      revision: required(row.frameRevision),
    })
    const stale = { ...decision, parent: required(disabled?.frameRevision) }
    db.setDisabled(user, true)
    db.setDisabled(user, false)
    await expect(service.resume(stale)).rejects.toThrow()
    const current = required(db.installedPlugin(user, plugin))
    db.resetDesktopState(user)
    await expect(
      service.resume({ ...decision, parent: required(current.frameRevision) }),
    ).rejects.toThrow()
    db.setSetting(reviewKey(user), "[]")
    const next = required(db.installedPlugin(user, plugin))
    const resumed = await service.resume({
      ...decision,
      parent: required(next.frameRevision),
    })
    expect(resumed.enabled).toBe(true)
    expect(resumed.id).toBe(row.id)
    expect(db.workers.deployment(row.id)?.endpointDigest).toBeNull()
  } finally {
    await close()
  }
})

test("post-commit cleanup failure preserves the activation receipt and retry after policy change", async () => {
  const { db, service, close } = setup()
  try {
    const f = fixture(db)
    const decision = f.stage()
    const row = await service.activate(decision)
    const { plugin } = decision
    const binds = [{ user, plugin, revision: required(row.frameRevision) }]
    const group = service.connect(binds, service.placementKey(binds))
    const stop = spyOn(group, "revoke").mockRejectedValue(
      Error("container removal"),
    )
    const upgrade = f.stage(),
      op = crypto.randomUUID()
    service.install(op, upgrade)
    for (let i = 0; i < 100 && installReceipt(db, user, op).status === 202; i++)
      await Bun.sleep(5)
    expect(service.cleanupPending(user, plugin)).toBe(true)
    db.setSetting("plugin_install_policy", "auto")
    const status = await service.install(op, upgrade).json()
    expect(status.operation.state).toBe("completed")
    expect(status.plugin.warnings).toContain("Worker cleanup pending")
    stop.mockRestore()
  } finally {
    await close()
  }
})

test("concurrent startup shares cleanup and a transient failure can be retried", async () => {
  const { db, service, close } = setup()
  const runner = await import("./runner")
  const reap = spyOn(runner, "reapOrphans").mockRejectedValue(
    Error("Docker unavailable"),
  )
  try {
    const d = fixture(db).stage()
    const row = await service.activate(d)
    const bindings = [
      { user, plugin: d.plugin, revision: required(row.frameRevision) },
    ]
    const group = service.connect(bindings, service.placementKey(bindings))
    const invoke = () => group.invoke(d.plugin, input, signal)
    const attempts = await Promise.allSettled([invoke(), invoke()])
    expect(attempts.map((a) => a.status)).toEqual(["rejected", "rejected"])
    expect(reap).toHaveBeenCalledTimes(1)
    await expect(invoke()).rejects.toThrow()
    expect(reap).toHaveBeenCalledTimes(2)
  } finally {
    reap.mockRestore()
    await close()
  }
})
