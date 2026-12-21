import { cpSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase } from "@open-bot/db"
import { parsePluginManifest } from "@open-bot/plugin-kit"
import { reviewKey } from "../plugin-review-state"
import { deploymentService } from "./deployments"
import { digest } from "./placement"
import { buildBundle } from "./stage"

export const image = process.env.TEST_WORKER_IMAGE ?? `sha256:${"1".repeat(64)}`
export function required<T>(value: T | undefined | null): T {
  if (value == null) throw Error("missing test fixture")
  return value
}
export const user = "alice"
export const signal = new AbortController().signal
export const input = { id: "sample", amount: 2 }
export function fixture(
  db: Db,
  kind = "intake",
  code?: string,
  user = "alice",
  transform?: (raw: string) => string,
) {
  const root = `${import.meta.dir}/../../../../examples/workers/${kind}`
  const json = readFileSync(`${root}/open-bot.plugin.json`, "utf8")
  const raw = transform ? transform(json) : json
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
const retained = new Set<string>()
export function setup(
  processes?: 1 | 4,
  options: {
    idleMs?: number
    reopen?: string
    account?: string
    snapshot?: string
  } = {},
) {
  if (options.reopen !== undefined && !retained.delete(options.reopen))
    throw Error("Not a retained test directory")
  const dir = options.reopen ?? mkdtempSync(join(tmpdir(), "ob-deploy-"))
  if (options.snapshot) {
    if (options.reopen || !/^ob-deploy-[a-zA-Z0-9]+$/.test(options.snapshot))
      throw Error("Invalid test snapshot")
    cpSync(join(tmpdir(), options.snapshot), dir, {
      recursive: true,
      filter(source) {
        const st = lstatSync(source)
        if (
          st.uid !== process.getuid?.() ||
          (!st.isFile() && !st.isDirectory())
        )
          throw Error("Unexpected snapshot entry")
        return true
      },
    })
  }
  const path = join(dir, "live.sqlite")
  const db = openDatabase(path)
  if (!options.reopen && !options.snapshot)
    db.createUser({
      id: options.account ?? user,
      role: "admin",
      email: "test@invalid",
      passwordHash: "-",
      disabled: false,
      mustChangePassword: false,
      createdAt: 1,
    })
  const instance = `deployment-${crypto.randomUUID()}`
  const service = deploymentService(
    db,
    image,
    instance,
    processes,
    options.idleMs === undefined ? {} : { idleMs: options.idleMs },
  )
  return {
    path,
    instance,
    dir,
    db,
    service,
    async close(keep = false) {
      try {
        await service.shutdown()
        if (keep) retained.add(dir)
      } finally {
        db.close()
        if (!retained.has(dir)) rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}
