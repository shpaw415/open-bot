import type { Db, User } from "@open-bot/db"
import {
  type PluginManifest,
  pluginPermissionSummary,
  validatePluginManifest,
} from "@open-bot/plugin-kit"
import { HttpError } from "./http-error"
import { managedPlugin, serializePlugins } from "./pack-plugin-state"
import { packHold, packRefusal } from "./pack-state"
import {
  type Checkpoint,
  checkpoint,
  conflicts,
  edges,
  graphRevision,
  installedGraph,
  isWorkerInstall,
  manifestHash,
  recoveryPoint,
  refusal,
  risky,
} from "./plugin-dependencies"
import { resolveDependencies } from "./plugin-resolver"
import {
  fetchDetail,
  licenseFor,
  type MarketDetail,
  marketReview,
  prepareMarketplace,
  userMarketKey,
} from "./plugins"
import {
  applyPluginInstall,
  dependencyInstall,
  type MarketplaceEntry,
  type PluginInstallOptions,
  setPluginEnabled,
} from "./plugins-apply"

function entry(detail: MarketDetail): MarketplaceEntry {
  return {
    id: detail.manifest.id,
    version: detail.manifest.version,
    status: detail.plugin.status,
    manifest: detail.manifest,
    readme: detail.readme,
    downloads: detail.plugin.downloads,
  }
}

function verifyRecovery(point: Checkpoint, detail: MarketDetail) {
  const review = marketReview(detail)
  if (
    detail.plugin.status !== "approved" ||
    review.securityStatus !== "pass" ||
    point.manifestHash !== manifestHash(detail.manifest) ||
    (point.artifact ?? null) !== (review.artifact ?? null)
  )
    throw new HttpError(
      409,
      "Previous release is no longer approved or its manifest or artifact changed",
      "rollback_changed",
    )
}

async function entitlement(db: Db, user: User, detail: MarketDetail) {
  if (
    (detail.plugin.priceCents ?? 0) > 0 &&
    (!userMarketKey(db, user.id) ||
      !(await licenseFor(db, detail.plugin.id, user.id)).licensed)
  )
    throw new HttpError(
      402,
      `Purchase ${detail.plugin.id} before installing this dependency`,
      "dependency_license",
    )
}

// Never uninstall during compensation: uninstall would delete the plugin's DB.
// Re-fetch the old review and entitlement even when the artifact is cached.
async function prepareRecovery(db: Db, user: User, point: Checkpoint) {
  const id = point.pluginId
  if (managedPlugin(db, user.id, id)) throw Error("Managed release")
  const detail = await fetchDetail(db, id, point.version)
  verifyRecovery(point, detail)
  await entitlement(db, user, detail)
  const prepared = await prepareMarketplace(db, user, detail, true)
  return {
    target: entry(detail),
    options: {
      ...prepared,
      settings: point.settings,
      [dependencyInstall]: { approved: [], rollback: true },
    },
  }
}

async function recover(db: Db, user: User, points: Checkpoint[]) {
  if (!points.length) return
  const graph = installedGraph(db.installedPlugins(user.id))
  const steps = []
  for (const point of points) {
    const step = await prepareRecovery(db, user, point)
    graph.set(point.pluginId, {
      manifest: step.target.manifest,
      enabled: graph.get(point.pluginId)?.enabled ?? true,
    })
    steps.push(step)
  }
  const issues = conflicts(graph, new Set(points.map((p) => p.pluginId)))
  if (issues.length) throw refusal(issues)
  for (const step of steps) {
    const restored = await applyPluginInstall(
      db,
      user,
      step.target,
      step.options,
    )
    if (
      (restored.page.error && !restored.page.pending) ||
      restored.applied.init?.ok === false
    )
      throw Error("Restore health unconfirmed")
  }
}

export async function deployPlugin(
  db: Db,
  user: User,
  body: Record<string, unknown>,
  root: MarketplaceEntry,
  options: PluginInstallOptions,
  market: MarketDetail | undefined,
  changed: () => void,
  localRevision?: string,
) {
  const rows = db.installedPlugins(user.id)
  // Reject the whole plan before preparing or applying any of its providers.
  if (rows.some((row) => row.pluginId === root.id && isWorkerInstall(row)))
    throw new HttpError(
      409,
      "A Worker occupies this plugin ID",
      "worker_conflict",
    )
  const revision = graphRevision(db, user.id, rows)
  const installed = installedGraph(rows)
  const rollback =
    typeof body.rollback === "string"
      ? recoveryPoint(db, user.id, body.rollback, root.id)
      : undefined
  if (rollback) {
    if (!market)
      throw new HttpError(
        409,
        "Only marketplace releases support this recovery point",
        "rollback_unavailable",
      )
    verifyRecovery(rollback, market)
  }
  const details = new Map<string, MarketDetail>()
  const listings = new Map<string, MarketDetail>()
  let reads = 0
  async function read(id: string, version?: string) {
    if (++reads > 64)
      throw new HttpError(
        409,
        "Dependency lookup limit reached",
        "dependency_limit",
      )
    const detail = await fetchDetail(db, id, version)
    if (detail.plugin.id !== id || detail.manifest.id !== id)
      throw new HttpError(
        409,
        "Dependency listing changed",
        "dependency_changed",
      )
    details.set(`${id}@${detail.manifest.version}`, detail)
    return detail
  }
  const restore = new Map<string, string>()
  for (const lock of rollback?.locks ?? []) {
    if (
      lock.consumer === root.id &&
      !lock.optional &&
      lock.status === "ok" &&
      lock.version
    )
      restore.set(lock.provider, lock.version)
  }
  const plan = await resolveDependencies(installed, root.manifest, {
    restore,
    fixed: (id) =>
      !!managedPlugin(db, user.id, id) ||
      rows.some(
        (r) =>
          r.pluginId === id && (r.source === "local" || isWorkerInstall(r)),
      ),
    async versions(id) {
      const detail = listings.get(id) ?? (await read(id))
      listings.set(id, detail)
      return detail.versions
        .filter(
          (v) =>
            v.securityStatus === "pass" ||
            (v.version === detail.manifest.version &&
              marketReview(detail).securityStatus === "pass"),
        )
        .map((v) => v.version)
    },
    async release(id, v) {
      const detail = details.get(`${id}@${v}`) ?? (await read(id, v))
      if (
        detail.plugin.status !== "approved" ||
        marketReview(detail).securityStatus !== "pass" ||
        !validatePluginManifest(detail.manifest).ok
      )
        return null
      return detail.manifest
    },
  })
  const providerUpdate =
    rows.some((row) =>
      Object.hasOwn(
        (row.manifest as PluginManifest).dependencies ?? {},
        root.id,
      ),
    ) && installed.get(root.id)?.manifest.version !== root.version
  const requiresPlan =
    providerUpdate ||
    !!rollback ||
    plan.changes.length > 1 ||
    plan.issues.length > 0 ||
    body.preview === true ||
    body.dependencyDigest !== undefined
  // A single reversible marketplace replacement still gets compensation,
  // even when there are no extra permissions or dependencies to approve.
  const old = installed.get(root.id)?.manifest
  const protectUpgrade =
    market &&
    old &&
    old.version !== root.version &&
    !risky(old) &&
    !risky(root.manifest) &&
    rows.some((r) => r.pluginId === root.id && r.source === "marketplace")
  if (!requiresPlan && !protectUpgrade) {
    const prepared = market
      ? await prepareMarketplace(
          db,
          user,
          market,
          body.reviewDigest !== undefined,
          options.progress,
          body.restartDownload === true,
        )
      : {}
    return applyPluginInstall(db, user, root, { ...options, ...prepared })
  }
  const actions = plan.changes.map((id) => {
    const manifest = plan.graph.get(id)?.manifest
    if (!manifest) throw Error("Missing dependency manifest")
    const detail =
      id === root.id ? market : details.get(`${id}@${manifest.version}`)
    if (!detail && id !== root.id) throw Error("Missing dependency release")
    return {
      manifest,
      detail,
      target: id === root.id ? root : detail && entry(detail),
    }
  })
  for (const { detail, manifest } of actions) {
    if (detail && manifest.id !== root.id) await entitlement(db, user, detail)
  }
  const changes = actions.map(({ manifest, detail }) => ({
    id: manifest.id,
    from: installed.get(manifest.id)?.manifest.version ?? null,
    version: manifest.version,
    permissions: pluginPermissionSummary(manifest),
    setup: manifest.setup?.commands ?? [],
    risky:
      risky(manifest) ||
      risky(installed.get(manifest.id)?.manifest ?? manifest),
    review: detail
      ? marketReview(detail).reviewDigest
      : manifestHash([manifest, options.localPath, localRevision]),
  }))
  const digest = manifestHash([
    user.id,
    revision,
    changes,
    plan.issues,
    rollback?.id,
    body.settings,
  ])
  if (
    requiresPlan &&
    (body.preview === true ||
      body.confirm !== true ||
      body.dependencyDigest !== digest ||
      (plan.issues.length && body.override !== true))
  ) {
    return Response.json(
      {
        code: "dependency_plan",
        error: plan.issues.length
          ? "Review incompatible plugin versions"
          : "Review plugin changes",
        dependencyPlan: {
          digest,
          changes,
          conflicts: plan.issues,
          rollback: rollback?.id,
          locks: edges(plan.graph).filter((e) =>
            plan.changes.includes(e.consumer),
          ),
        },
      },
      { status: 409 },
    )
  }
  // Stage all reviewed bytes before the first mutation. Neither request flags
  // nor a stack install can supply the internal queue capability.
  const staged: { target: MarketplaceEntry; options: PluginInstallOptions }[] =
    []
  for (const { manifest, detail, target } of actions) {
    if (!target) throw Error("Missing dependency release")
    const primary = manifest.id === root.id
    const prepared = detail
      ? await prepareMarketplace(
          db,
          user,
          detail,
          requiresPlan || body.reviewDigest !== undefined,
          options.progress,
          body.restartDownload === true,
        )
      : {}
    staged.push({
      target,
      options: {
        ...(primary ? options : {}),
        ...prepared,
        ...(primary && rollback ? { settings: rollback.settings } : {}),
        [dependencyInstall]: {
          approved: plan.issues,
          rollback: primary && !!rollback,
        },
      },
    })
  }
  return serializePlugins(user.id, async () => {
    if (graphRevision(db, user.id, db.installedPlugins(user.id)) !== revision)
      throw new HttpError(
        409,
        "Installed plugins changed. Review the plan again.",
        "dependency_changed",
      )
    const undo: Checkpoint[] = []
    const applied: string[] = []
    // Freeze all old locks before replacing any provider in the graph.
    const points = staged.map((step) =>
      step.options.source === "local"
        ? undefined
        : checkpoint(db, user.id, step.target.manifest),
    )
    let result: Awaited<ReturnType<typeof applyPluginInstall>> | undefined
    try {
      for (const [index, step] of staged.entries()) {
        const id = step.target.id
        const hold = packHold(db, user.id, id)
        if (hold) throw packRefusal(id, hold)
        const previous = points[index]
        const approval = step.options[dependencyInstall]
        if (approval) approval.previous = previous
        if (previous && !previous.risky) undo.push(previous)
        result = await applyPluginInstall(db, user, step.target, step.options)
        applied.push(id)
        if (
          result.applied.init?.ok === false ||
          (result.page.error && !result.page.pending)
        )
          throw new HttpError(
            502,
            `Health check failed for ${id}`,
            "dependency_health",
          )
      }
      if (!result) throw Error("Missing install result")
      return result
    } catch (error) {
      const restored: string[] = []
      const failed: string[] = []
      const paused: string[] = []
      // Pause new dependencies in reverse order, keeping data and settings.
      // The ordinary dependency guard still protects other enabled consumers.
      for (const id of [...applied].reverse()) {
        if (installed.has(id) || managedPlugin(db, user.id, id)) continue
        const row = db.installedPlugin(user.id, id)
        if (!row?.enabled || risky(row.manifest as PluginManifest)) continue
        try {
          await setPluginEnabled(db, user, row, false, dependencyInstall)
          paused.push(id)
        } catch {
          failed.push(id)
        }
      }
      try {
        await recover(db, user, undo)
        restored.push(...undo.map((p) => p.pluginId))
      } catch {
        failed.push(...undo.map((p) => p.pluginId))
      }
      const remaining = applied.filter(
        (id) => !restored.includes(id) && !paused.includes(id),
      )
      const message = [
        error instanceof Error ? error.message : "Install failed",
        restored.length && `Restored ${restored.join(", ")}`,
        paused.length && `Disabled new plugins ${paused.join(", ")}`,
        failed.length && `Recovery unconfirmed for ${failed.join(", ")}`,
        remaining.length &&
          `Inspect remaining changes to ${remaining.join(", ")}`,
      ]
        .filter(Boolean)
        .join(". ")
      throw new HttpError(
        error instanceof HttpError ? error.status : 502,
        message,
        "dependency_install_failed",
      )
    } finally {
      changed()
    }
  })
}
