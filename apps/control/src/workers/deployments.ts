import type { Db } from "@open-bot/db"
import { HttpError } from "../http-error"
import { personalMutation } from "../pack-state"
import { reapWorkerLedgers } from "../plugin-db"
import { startInstall } from "../plugin-install-receipts"
import { withPluginPageUpdate } from "../plugin-pages"
import { pluginInstallPolicy } from "../plugins"
import { digest, type Placement, prepare, unavailable } from "./placement"
import { drain, workerPool } from "./pool"
import { reapOrphans } from "./runner"
import { assertReviewed, member, stageWorker, verifyBundle } from "./stage"

// Internal host decisions only. Neither the HTTP plugin manager nor a manifest
// supplies these values. Even auto installs require explicit owner confirmation.
type Decision = {
  user: string
  plugin: string
  id: string
  digest: string
  parent: string | null
  ownerConfirmed: true
  rollback?: true
}
export type Binding = { user: string; plugin: string; revision: string }
type Live = {
  id: string
  members: Binding[]
  recentFailure: () => boolean
  health: () => string
  revoke: () => Promise<void>
  invoke: (
    plugin: string,
    value: unknown,
    signal: AbortSignal,
    authorize?: () => void,
  ) => Promise<unknown>
}

export function deploymentService(
  db: Db,
  image: string,
  instance: string,
  processes: 1 | 4 = 4,
  limits: { idleMs?: number } = {},
) {
  // The lifecycle owner holds the instance lease. All probes and serving
  // groups share this pool and one startup reconciliation before first use.
  // One account can admit sixteen orders, including a cold burst at one slot.
  const pool = workerPool(instance, image, {
    ...limits,
    processes,
    perSlot: 16,
  })
  const changes = new Set<(user: string, plugin: string) => void>()
  const lifetime = new AbortController()
  const stopped = lifetime.signal
  let startup: Promise<void> | undefined
  function ready() {
    stopped.throwIfAborted()
    startup ??= reapOrphans(instance).catch((error) => {
      startup = undefined
      throw error
    })
    return startup
  }
  const cleanupFailures = new Set<string>()
  const open = new Map<string, Live>()
  const key = (user: string, plugin: string) => JSON.stringify([user, plugin])

  function current(user: string, plugin: string, expected: string) {
    const row = db.installedPlugin(user, plugin)
    if (
      !row ||
      row.frameRevision !== expected ||
      !row.applied.worker ||
      !Object.hasOwn(row.manifest, "worker") ||
      !db.workers.deployment(row.id)
    )
      throw unavailable()
    return row
  }
  function release(
    user: string,
    plugin: string,
    phase: "staged" | "active" | "previous",
  ) {
    const bundle = db.workers.bundle(user, plugin, phase)
    if (!bundle) throw unavailable()
    const snapshot = verifyBundle(
      bundle.payload,
      bundle.digest,
      user,
      plugin,
      image,
    )
    return { bundle, snapshot }
  }
  function change<T>(
    user: string,
    plugin: string,
    commit: () => T,
    remove = false,
  ) {
    return personalMutation(
      db,
      user,
      plugin,
      () =>
        withPluginPageUpdate(user, plugin, async () => {
          stopped.throwIfAborted()
          const result = db.atomic(commit)
          for (const cancel of changes) cancel(user, plugin)
          const ownerKey = key(user, plugin)
          // After commit the revision fence already blocks the old group.
          // A failed container removal must not turn success into a failed receipt.
          try {
            await open.get(ownerKey)?.revoke()
          } catch {
            cleanupFailures.add(ownerKey)
          }
          return result
        }),
      remove,
    )
  }

  function activate(
    decision: Decision,
    authorize?: () => void,
    committing?: () => void,
  ) {
    const {
      user,
      plugin,
      id,
      parent,
      ownerConfirmed,
      digest: expected,
    } = decision
    return change(user, plugin, () => {
      authorize?.()
      const { bundle, snapshot } = release(
        user,
        plugin,
        decision.rollback ? "previous" : "staged",
      )
      const old = db.installedPlugin(user, plugin)
      if (
        !ownerConfirmed ||
        bundle.id !== id ||
        bundle.digest !== expected ||
        (!decision.rollback && bundle.parentRevision !== parent) ||
        (old?.frameRevision ?? null) !== parent ||
        (old &&
          (!old.applied.worker ||
            !Object.hasOwn(old.manifest, "worker") ||
            !db.workers.deployment(old.id))) ||
        (!decision.rollback && bundle.createdAt < Date.now() - 86400000)
      )
        throw unavailable()
      // A previous release already passed review and the private probe. Its
      // checkout may have been replaced in the rolling review history.
      if (decision.rollback) {
        if (!old || !parent || db.workers.bundle(user, plugin, "staged"))
          throw unavailable()
        const active = release(user, plugin, "active")
        if (
          old.applied.worker?.digest !== active.bundle.digest ||
          db.workers.deployment(old.id)?.bundleId !== active.bundle.id
        )
          throw unavailable()
      } else assertReviewed(db, snapshot)
      committing?.()
      const { name, version } = snapshot.manifest
      const now = Date.now()
      // Legacy binaries only ever see inert metadata. No file, snapshot path,
      // setup, page server, database, webhook token or desktop permissions.
      db.createInstalledPlugin({
        id: old?.id ?? crypto.randomUUID(),
        userId: user,
        pluginId: plugin,
        version,
        manifest: JSON.stringify({
          id: plugin,
          name,
          version,
          worker: {
            entry: snapshot.manifest.worker?.entry,
            objects: snapshot.manifest.worker?.objects,
            socket: snapshot.manifest.worker?.socket,
          },
        }),
        source: "local",
        readme: null,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
      db.setInstalledPluginEnabled(user, plugin, true)
      db.setInstalledPluginWebhookToken(user, plugin, null)
      const trigger = snapshot.manifest.worker?.triggers?.[0]
      db.setInstalledPluginApplied(user, plugin, {
        worker: {
          digest: expected,
          revision: snapshot.revision,
          ...(trigger
            ? {
                trigger: {
                  path: trigger.path,
                  binding: trigger.binding,
                  operation: trigger.operation,
                },
              }
            : {}),
        },
        personaIds: [],
        cronJobIds: [],
        skills: [],
        keys: [],
        tools: [],
        opencode: false,
      })
      const row = db.installedPlugin(user, plugin)
      if (!row?.frameRevision) throw unavailable()
      db.workers.promote(
        user,
        plugin,
        id,
        row.id,
        row.frameRevision,
        crypto.randomUUID(),
        decision.rollback,
      )
      return row
    })
  }

  function live(binding: Binding) {
    const { user, plugin, revision } = binding
    const row = current(user, plugin, revision)
    const d = db.workers.deployment(row.id)
    const owner = db.userById(user)
    if (
      !owner ||
      owner.disabled ||
      !row.enabled ||
      !d?.authority ||
      d.revision !== revision
    )
      throw unavailable()
    const { bundle, snapshot } = release(user, plugin, "active")
    if (
      d.bundleId !== bundle.id ||
      row.applied.worker?.digest !== bundle.digest
    )
      throw unavailable()
    return {
      ...member(snapshot),
      revision,
      authority: d.authority,
      compiled: JSON.parse(bundle.payload).compiled as string,
    }
  }

  // A shared roster is a distinct operator decision. The approved key includes
  // each emitted module, authority, deployment revision and the runtime image.
  function roster(bindings: Binding[], group?: string): Placement {
    if (!bindings.length) throw unavailable()
    return {
      account: bindings[0].user,
      group,
      generation: digest(JSON.stringify(bindings)),
      members: bindings.map((binding) => ({
        ...live(binding),
        sharing: group,
      })),
    }
  }
  function connect(request: Binding[], approvedKey: string, group?: string) {
    const bindings = structuredClone(request)
    const placement = roster(bindings, group)
    if (prepare(placement, image).key !== approvedKey) throw unavailable()
    let retired = false
    const check = () => {
      if (
        retired ||
        !bindings.every(({ user, plugin, revision }, i) =>
          db.workers.authorized(
            user,
            plugin,
            revision,
            placement.members[i].authority,
          ),
        )
      )
        throw unavailable()
    }
    const handle = pool.register(placement, check)
    const keys = bindings.map((b) => key(b.user, b.plugin))
    const connection = {
      id: crypto.randomUUID(),
      members: bindings,
      health: handle.health,
      recentFailure: handle.recentFailure,
      async revoke() {
        retired = true
        await handle.revoke()
        for (const k of keys) if (open.get(k) === connection) open.delete(k)
      },
      async invoke(
        plugin: string,
        value: unknown,
        signal: AbortSignal,
        authorize?: () => void,
      ) {
        await ready()
        check()
        authorize?.()
        const result = await handle.invoke(plugin, value, signal, authorize)
        check()
        return result
      },
    }
    for (const k of keys) open.set(k, connection)
    return connection
  }

  async function shutdown() {
    lifetime.abort()
    // Finish orphan discovery before the instance lease can change hands.
    await drain([pool.shutdown(), startup])
  }

  return {
    image,
    ready,
    // Exercise the actual adapter and its sandbox with fixed, inert input.
    // This group has no installed identity, grants, broker or SQLite writer.
    async probe() {
      await ready()
      const source =
        "export default function check(input, env) { return env.receipt(input) }"
      const handle = pool.register({
        account: ":startup-probe",
        generation: "startup",
        members: [
          {
            account: ":startup-probe",
            installation: "probe",
            revision: "startup",
            authority: "probe",
            source,
            digest: digest(source),
            entry: "probe.js",
            trust: "operator-approved-local",
            input: { nonce: "string" },
            target: { effect: "database.receipt" },
          },
        ],
      })
      try {
        const nonce = crypto.randomUUID()
        const result = await handle.invoke("probe", { nonce }, stopped)
        if (!("row" in result) || result.row.nonce !== nonce)
          throw unavailable()
      } finally {
        await handle.revoke()
      }
    },
    stopped,
    onChange(cancel: (user: string, plugin: string) => void) {
      changes.add(cancel)
      return () => changes.delete(cancel)
    },
    activate,
    connect,
    placement({ user, plugin, revision }: Binding) {
      const active = open.get(key(user, plugin))
      if (
        !active?.members.some(
          (m) => m.plugin === plugin && m.revision === revision,
        )
      )
        return
      return {
        id: active.id,
        peers: active.members
          .filter((m) => m.plugin !== plugin)
          .map((m) => m.plugin),
        health: active.health(),
        ...(active.recentFailure() ? { recentFailure: true as const } : {}),
      }
    },
    async disconnect({ user, plugin, revision }: Binding) {
      current(user, plugin, revision)
      const active = open.get(key(user, plugin))
      if (!active) throw unavailable()
      for (const member of active.members)
        for (const cancel of changes) cancel(member.user, member.plugin)
      await active.revoke()
    },
    dispatch(
      binding: Binding,
      input: unknown,
      signal: AbortSignal,
      authorize: () => void,
    ) {
      const { user, plugin, revision } = binding
      current(user, plugin, revision)
      const target = open.get(key(user, plugin))
      if (!target) throw unavailable()
      return target.invoke(plugin, input, signal, authorize)
    },
    cleanupPending: (user: string, plugin: string) =>
      cleanupFailures.has(key(user, plugin)),
    stage: (
      snapshot: Parameters<typeof stageWorker>[1],
      operatorDigest: string,
      sample: unknown,
      authorize?: () => void,
    ) =>
      stageWorker(
        db,
        snapshot,
        image,
        operatorDigest,
        sample,
        async (m, value) => {
          await ready()
          const installation = `probe:${m.installation}`
          const probe = pool.register({
            account: m.account,
            generation: m.revision,
            members: [{ ...m, installation }],
          })
          try {
            await probe.invoke(
              installation,
              value,
              AbortSignal.timeout(10000),
              authorize,
            )
          } finally {
            await probe.revoke()
          }
        },
        stopped,
        authorize,
      ),
    // An assigned runner must use the same verified active bundle as a
    // dedicated local slot, without opening a local serving connection.
    assignedPlacement(binding: Binding) {
      stopped.throwIfAborted()
      const id = key(binding.user, binding.plugin)
      if (open.has(id) || cleanupFailures.has(id)) throw unavailable()
      return roster([binding])
    },
    placementKey: (bindings: Binding[], group?: string) =>
      prepare(roster(bindings, group), image).key,
    install(operationId: string, decision: Decision, authorize?: () => void) {
      stopped.throwIfAborted()
      const fixed = structuredClone(decision)
      return startInstall(
        db,
        fixed.user,
        operationId,
        { local: true, worker: fixed },
        async () => {
          if (pluginInstallPolicy(db) === "manual" && !fixed.ownerConfirmed)
            throw unavailable()
          let committing = false
          const row = await activate(fixed, authorize, () => {
            committing = true
          }).catch(() => {
            // The receipt survives restarts. Never persist a thrown message
            // from validation, SQLite or a private filesystem.
            throw new HttpError(
              409,
              "Worker deployment failed",
              committing ? "worker_commit" : "worker_validation",
            )
          })
          return Response.json({
            plugin: {
              pluginId: row.pluginId,
              version: row.version,
              source: row.source,
              name: row.manifest.name,
              warnings: cleanupFailures.has(key(fixed.user, fixed.plugin))
                ? ["Worker cleanup pending"]
                : [],
            },
          })
        },
        "activating_worker",
      )
    },
    disable({ user, plugin, revision }: Binding, authorize?: () => void) {
      return change(user, plugin, () => {
        authorize?.()
        current(user, plugin, revision)
        return db.setInstalledPluginEnabled(user, plugin, false)
      })
    },
    resume(
      { user, plugin, id, parent, digest: expected, ownerConfirmed }: Decision,
      authorize?: () => void,
    ) {
      return change(user, plugin, () => {
        authorize?.()
        if (!parent || !ownerConfirmed) throw unavailable()
        const row = current(user, plugin, parent)
        const { bundle } = release(user, plugin, "active")
        if (
          row.enabled ||
          bundle.id !== id ||
          bundle.digest !== expected ||
          row.applied.worker?.digest !== expected
        )
          throw unavailable()
        // Closed review evidence travels with the approved bytes. The rolling
        // council history may now describe a newer, unsuccessful upgrade.
        const owner = db.userById(user)
        if (!owner || owner.disabled) throw unavailable()
        const next = db.setInstalledPluginEnabled(user, plugin, true)
        if (!next?.frameRevision) throw unavailable()
        db.workers.resume(row.id, id, next.frameRevision, crypto.randomUUID())
        return next
      })
    },
    rotate(
      { user, plugin, revision }: Binding,
      endpointDigest: string | null,
      authorize?: () => void,
    ) {
      return change(user, plugin, () => {
        authorize?.()
        const row = current(user, plugin, revision)
        return db.workers.rotate(row.id, revision, endpointDigest)
      })
    },
    remove({ user, plugin, revision }: Binding, authorize?: () => void) {
      return change(
        user,
        plugin,
        () => {
          authorize?.()
          const row = current(user, plugin, revision)
          const removed = db.deleteInstalledPlugin(user, plugin)
          return { removed, id: row.id }
        },
        true,
      ).then(async ({ removed, id }) => {
        if (removed) {
          try {
            if ((await reapWorkerLedgers(db)).includes(id))
              cleanupFailures.add(key(user, plugin))
          } catch {
            cleanupFailures.add(key(user, plugin))
          }
        }
        return removed
      })
    },
    shutdown,
    // A normal restart retains approvals. A downgrade must explicitly close
    // admission and invalidate persistent grants before old binaries start.
    async rollback() {
      lifetime.abort()
      try {
        db.workers.quarantine()
      } finally {
        await shutdown()
        // A downgrade can be the first operation after an unclean restart.
        // Keep the instance lease until its previously owned runners are gone.
        await reapOrphans(instance)
      }
    },
  }
}
