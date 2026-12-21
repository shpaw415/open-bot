import {
  compareApiVersion,
  matchesPluginRange,
  PLUGIN_API_VERSION_PATTERN,
  type PluginManifest,
} from "@open-bot/plugin-kit"
import { HttpError } from "./http-error"
import {
  conflicts,
  dependencyOrder,
  type Edge,
  edges,
  type Graph,
  refusal,
} from "./plugin-dependencies"

type Catalog = {
  versions: (id: string) => Promise<string[]>
  release: (id: string, version: string) => Promise<PluginManifest | null>
  fixed: (id: string) => boolean
  restore?: Map<string, string>
}

// Resolve one version per account. Recompute constraints after each choice:
// replacing a plugin can add or remove an entire transitive branch.
export async function resolveDependencies(
  installed: Graph,
  root: PluginManifest,
  catalog: Catalog,
) {
  const base = new Map(installed)
  base.set(root.id, {
    manifest: root,
    enabled: installed.get(root.id)?.enabled ?? true,
  })
  let attempts = 0
  let problem: HttpError | undefined
  let fallback: { graph: Graph; issues: Edge[]; changes: string[] } | undefined
  async function search(
    graph: Graph,
    selected: Set<string>,
  ): Promise<typeof fallback> {
    if (++attempts > 256 || selected.size > 64)
      throw new HttpError(
        409,
        "Dependency search limit reached. Pin narrower versions.",
        "dependency_limit",
      )
    const all = edges(graph).filter((e) => !e.optional)
    const id = all.find(
      (e) => selected.has(e.consumer) && !selected.has(e.provider),
    )?.provider
    if (!id) {
      const touched = new Set(
        [...selected].filter(
          (key) => key === root.id || graph.get(key) !== installed.get(key),
        ),
      )
      try {
        const issues = conflicts(graph, touched)
        const changes = dependencyOrder(graph).filter((key) => touched.has(key))
        if (!issues.length) return { graph, issues, changes }
        if (
          issues.every(
            (e) =>
              e.status === "incompatible" &&
              !catalog.fixed(e.consumer) &&
              !catalog.fixed(e.provider),
          )
        ) {
          if (
            !fallback ||
            issues.length < fallback.issues.length ||
            (issues.length === fallback.issues.length &&
              changes.length < fallback.changes.length)
          )
            fallback = { graph, issues, changes }
        }
        problem ??= refusal(issues)
      } catch (err) {
        if (!(err instanceof HttpError)) throw err
        problem ??= err
      }
      return
    }
    const next = new Set([...selected, id])
    const constraints = all.filter(
      (e) => e.provider === id && selected.has(e.consumer),
    )
    const current = graph.get(id)
    const pin = catalog.restore?.get(id)
    const matches = (version: string) =>
      (!pin || pin === version) &&
      constraints.every((e) => matchesPluginRange(version, e.range))
    if (
      current?.enabled &&
      !current.failed &&
      matches(current.manifest.version)
    ) {
      const result = await search(graph, next)
      if (result) return result
    }
    if (current?.failed || (current && !current.enabled)) {
      problem ??= refusal(constraints)
      return
    }
    if (!catalog.fixed(id)) {
      const candidates = (await catalog.versions(id)).filter(
        (v) =>
          PLUGIN_API_VERSION_PATTERN.test(v) &&
          matches(v) &&
          v !== current?.manifest.version,
      )
      candidates.sort((a, b) => compareApiVersion(b, a))
      for (const version of candidates) {
        const manifest = await catalog.release(id, version)
        if (!manifest) continue
        const result = await search(
          new Map(graph).set(id, { manifest, enabled: true }),
          next,
        )
        if (result) return result
      }
    }
    if (pin && current?.manifest.version !== pin) {
      problem ??= new HttpError(
        409,
        `Cannot restore locked dependency ${id}@${pin}`,
        "rollback_unavailable",
      )
      return
    }
    if (current && !matches(current.manifest.version)) {
      const result = await search(graph, next)
      if (result) return result
    }
    problem ??= refusal(constraints)
  }
  const result = await search(base, new Set([root.id]))
  if (result) return result
  if (fallback) return fallback
  throw (
    problem ??
    new HttpError(409, "No compatible dependency plan", "dependency_conflict")
  )
}
