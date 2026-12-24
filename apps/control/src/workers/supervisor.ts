import { lstatSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import type { Db } from "@open-bot/db"
import { workerFeatureRequests } from "../env"
import { reapWorkerLedgers } from "../plugin-db"
import { deploymentService } from "./deployments"
import type { WorkerPilot } from "./http"
import { workerLease } from "./lease"
import { unavailable } from "./placement"
import { drain } from "./pool"
import { checkWorkerImage, reapOrphans } from "./runner"

type Status =
  | "disabled"
  | "storage"
  | "configuration"
  | "cleanup"
  | "image"
  | "probe"
  | "timeout"
  | "ready"
  | "stopped"

// Construct before applyPendingRestore. A competing control process must
// exit before any database, ledger or Docker mutation.
export function workerSupervisor(
  dir: string,
  env: Record<string, string | undefined> = process.env,
  timeoutMs = 30000,
) {
  // Run before pending restore, migrations, Docker and any listeners. Even
  // a damaged marker or dangling symlink keeps a received controller offline.
  // Create first so a no-replace handoff cannot race into a missing
  // directory between the marker check and lease acquisition.
  mkdirSync(dir, { recursive: true })
  if (lstatSync(join(dir, ".standby-hold"), { throwIfNoEntry: false }))
    throw Error("Standby is held offline")
  const flags = workerFeatureRequests(env)
  const image = env.OPEN_BOT_WORKER_IMAGE ?? ""
  const configured =
    flags.workers &&
    /^sha256:[a-f0-9]{64}$/.test(image) &&
    process.platform === "linux" &&
    process.arch === "x64"
  const lease = workerLease(dir, configured)
  let admitted = false
  let service: ReturnType<typeof deploymentService> | undefined
  let startup: Promise<void> | undefined
  let draining: Promise<void> | undefined
  let closing: Promise<void> | undefined
  const cancel = Promise.withResolvers<void>()

  async function recover(db: Db) {
    db.workers.recover()
    if (flags.durableObjects) db.objects.assertReady()
    if ((await reapWorkerLedgers(db)).length) throw unavailable()
  }

  async function boot(db: Db): Promise<Status> {
    const instance = lease?.instance
    if (configured && instance) service = deploymentService(db, image, instance)
    // Reap even if storage fails. Always recover storage when Docker fails.
    const [storage, cleanup] = await Promise.allSettled([
      recover(db),
      service ? service.ready() : instance ? reapOrphans(instance) : undefined,
    ])
    if (draining) return "stopped"
    if (cleanup.status === "rejected") return "cleanup"
    if (storage.status === "rejected") return "storage"
    if (!service) return flags.workers ? "configuration" : "disabled"
    try {
      await checkWorkerImage(image)
    } catch {
      return "image"
    }
    if (draining) return "stopped"
    try {
      await service.probe()
      return "ready"
    } catch {
      return "probe"
    }
  }

  // Stop admission immediately. Keep the lease through pending Docker
  // creation, orphan discovery and every retirement, including on timeout.
  function stopRuntime() {
    cancel.resolve()
    draining ??= drain([startup, service?.shutdown()])
    return draining
  }
  function shutdown() {
    admitted = false
    closing ??= stopRuntime().finally(() => lease?.release())
    return closing
  }
  async function start(db: Db): Promise<Status> {
    if (startup || closing) throw unavailable()
    const deadline = performance.now() + timeoutMs
    const timer = setTimeout(cancel.resolve, timeoutMs)
    const attempt = boot(db)
    startup = attempt.then(() => {})
    try {
      const phase = await Promise.race([attempt, cancel.promise])
      if (closing) return "stopped"
      const result = !phase || performance.now() >= deadline ? "timeout" : phase
      admitted = result === "ready"
      if (!admitted && result !== "disabled") {
        void stopRuntime().catch(() =>
          console.warn("Worker shutdown incomplete"),
        )
      }
      return result
    } finally {
      clearTimeout(timer)
    }
  }

  // Only the isolated listener supplies this trusted identity. Normal
  // control runs the readiness check without opening any public route.
  function pilot(
    identity: Pick<WorkerPilot, "owner" | "origin" | "proxyIp">,
  ): WorkerPilot | undefined {
    if (!admitted || !service || draining) return
    return {
      owner: identity.owner,
      origin: identity.origin,
      proxyIp: identity.proxyIp,
      service,
      objects: flags.durableObjects ? true : undefined,
      sockets: flags.webSockets ? true : undefined,
    }
  }
  return { start, pilot, shutdown }
}
