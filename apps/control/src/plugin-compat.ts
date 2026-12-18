import type { Db, InstalledPlugin, PluginCompatTestReceipt } from "@open-bot/db"
import {
  compareApiVersion,
  isValidFileSource,
  PLUGIN_API_VERSION_PATTERN,
  type PluginManifest,
} from "@open-bot/plugin-kit"
import { desktopPhase, opencodeExec } from "./docker"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import { forbiddenPageBuildSource } from "./plugin-artifact"
import {
  PAGE_HARDENED_BUNFIG,
  PAGE_HARDENED_TSCONFIG,
  pluginPageBin,
} from "./plugin-pages"
import { redactSecrets } from "./watchdog-rules"

export const COMPAT_RUNNER_PATH = "/opt/open-bot/plugin-compat-test.js"
export const COMPAT_PKG_JSON_PATH =
  "/opt/open-bot/node_modules/@open-bot/plugin-server/package.json"
const COMPAT_RECEIPT_PREFIX = "__OB_COMPAT_RECEIPT__:"
const UNAVAILABLE_COOLDOWN_MS = 5 * 60_000
const SANDBOX_TIMEOUT_SECONDS = 10
const EXEC_TIMEOUT_MS = 20_000

type ExecResult = { code: number; stdout: string; stderr: string }
export type CompatExecOps = {
  desktopPhase?: typeof desktopPhase
  execUser?: (
    userId: string,
    args: string[],
    timeoutMs?: number,
  ) => Promise<ExecResult>
}

const unavailableUntil = new Map<string, number>()
const activeSweeps = new Set<string>()
const activePluginRuns = new Map<string, Promise<PluginCompatTestReceipt>>()
const userInFlightCounts = new Map<string, number>()
const MAX_CONCURRENT_COMPAT_PER_USER = 2

export function clearCompatSweepState() {
  unavailableUntil.clear()
  activeSweeps.clear()
  activePluginRuns.clear()
  userInFlightCounts.clear()
}

export function pluginUsesServerFramework(row: {
  manifest: Record<string, unknown>
  applied?: InstalledPlugin["applied"]
}): boolean {
  const manifest = row.manifest as PluginManifest
  if (!manifest.dashboard?.pages?.entry) return false
  if (row.applied?.usesPluginServer === true) return true
  const minApi = manifest.compatibility?.minApiVersion
  return Boolean(minApi && compareApiVersion(minApi, "1.1.0") >= 0)
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function buildCompatTestScript(opts: {
  pluginId: string
  entryName: string
  entrySource: string | null
  localRoot: string | null
  declaredSources: readonly string[]
}): string {
  const safeEntrySource =
    opts.localRoot &&
    opts.entrySource &&
    isValidFileSource(opts.entrySource) &&
    !forbiddenPageBuildSource(opts.entrySource)
      ? opts.entrySource
      : null
  const targetArg = safeEntrySource ? `./${safeEntrySource}` : "./entry.js"
  const stageCmds: string[] = [
    "set -eu",
    "stage=$(mktemp -d /tmp/ob-compat.XXXXXX)",
    "trap 'rm -rf \"$stage\"' EXIT",
  ]
  if (opts.localRoot) {
    if (!safeEntrySource) {
      throw new HttpError(
        400,
        "Invalid or forbidden page server entry source",
        "compat_invalid_source",
      )
    }
    stageCmds.push(`real_root=$(realpath -- ${shellQuote(opts.localRoot)})`)
    for (const rel of opts.declaredSources) {
      const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "")
      if (
        !clean ||
        !isValidFileSource(clean) ||
        forbiddenPageBuildSource(clean)
      ) {
        continue
      }
      const srcPath = `${opts.localRoot}/${clean}`
      const quotedSrc = shellQuote(srcPath)
      const quotedClean = shellQuote(clean)
      stageCmds.push(
        `if [ -f ${quotedSrc} ] && [ ! -L ${quotedSrc} ]; then real_src=$(realpath -- ${quotedSrc}); case "$real_src" in "$real_root"/*) dest="$stage"/${quotedClean}; mkdir -p -- "$(dirname -- "$dest")" && cp -- "$real_src" "$dest" ;; esac; fi`,
      )
    }
  } else {
    const bin = pluginPageBin(opts.pluginId, opts.entryName)
    stageCmds.push(
      `[ -f ${shellQuote(bin)} ] && [ ! -L ${shellQuote(bin)} ] && cp -- ${shellQuote(bin)} "$stage/entry.js"`,
    )
  }
  stageCmds.push(
    `cd "$stage"`,
    `/usr/bin/ob-sandbox run --timeout ${SANDBOX_TIMEOUT_SECONDS} --copy -- bun --install=disable --config=${PAGE_HARDENED_BUNFIG} --tsconfig-override=${PAGE_HARDENED_TSCONFIG} run ${COMPAT_RUNNER_PATH} ${shellQuote(targetArg)} ${shellQuote(opts.pluginId)}`,
  )
  return stageCmds.join("\n")
}

export function parseCompatReceipt(
  stdout: string,
  stderr: string,
  exitCode: number,
  frameworkVersion: string,
  pluginVersion: string,
): PluginCompatTestReceipt {
  const ranAt = Date.now()
  const line = stdout
    .split(/\r?\n/)
    .filter((item) => item.startsWith(COMPAT_RECEIPT_PREFIX))
    .at(-1)
  if (line) {
    try {
      const parsed = JSON.parse(line.slice(COMPAT_RECEIPT_PREFIX.length)) as {
        ok?: unknown
        frameworkVersion?: unknown
        checks?: { name?: unknown; ok?: unknown; error?: unknown }[]
        error?: unknown
      }
      const ok = parsed.ok === true && exitCode === 0
      const version =
        typeof parsed.frameworkVersion === "string" &&
        PLUGIN_API_VERSION_PATTERN.test(parsed.frameworkVersion)
          ? parsed.frameworkVersion
          : frameworkVersion
      const checks = Array.isArray(parsed.checks) ? parsed.checks : []
      const failedChecks = checks
        .filter((c) => c && c.ok !== true)
        .slice(0, 8)
        .map((c) => {
          const name = typeof c.name === "string" ? c.name : "check"
          const err = typeof c.error === "string" ? `: ${c.error}` : ""
          return redactSecrets(`${name}${err}`).slice(0, 120)
        })
      const passedCount = checks.filter((c) => c && c.ok === true).length
      const summaryRaw = ok
        ? `Passed ${passedCount} compatibility check${passedCount === 1 ? "" : "s"}`
        : typeof parsed.error === "string" && parsed.error
          ? parsed.error
          : failedChecks.length > 0
            ? `${failedChecks.length} check${failedChecks.length === 1 ? "" : "s"} failed: ${failedChecks[0]}`
            : `Compatibility test failed (exit ${exitCode})`
      return {
        frameworkVersion: version,
        pluginVersion,
        ranAt,
        ok,
        summary: redactSecrets(summaryRaw).slice(0, 240),
        ...(failedChecks.length > 0 ? { failedChecks } : {}),
      }
    } catch {
      // Fall through to generic failure receipt below.
    }
  }
  const detail =
    stderr.trim().split(/\r?\n/).slice(-1)[0] ||
    (exitCode === 124
      ? `Compatibility test timed out after ${SANDBOX_TIMEOUT_SECONDS}s`
      : `Compatibility test failed (exit ${exitCode})`)
  return {
    frameworkVersion,
    pluginVersion,
    ranAt,
    ok: false,
    summary: redactSecrets(detail).slice(0, 240),
  }
}

export async function probeDesktopFrameworkVersion(
  userId: string,
  ops: CompatExecOps = {},
): Promise<string | null> {
  const exec = ops.execUser ?? opencodeExec
  const out = await exec(
    userId,
    [
      "sh",
      "-c",
      `if [ -f '${COMPAT_RUNNER_PATH}' ] && [ -f '${COMPAT_PKG_JSON_PATH}' ] && [ -x /usr/bin/ob-sandbox ]; then jq -r '.version // empty' '${COMPAT_PKG_JSON_PATH}' 2>/dev/null || true; fi`,
    ],
    5_000,
  ).catch(() => ({ code: 1, stdout: "", stderr: "" }))
  const version = out.stdout.trim()
  return out.code === 0 && /^\d+\.\d+\.\d+$/.test(version) ? version : null
}

export async function runPluginCompatTest(
  db: Db,
  userId: string,
  row: InstalledPlugin,
  hub?: Pick<EventHub, "emit">,
  ops: CompatExecOps = {},
): Promise<PluginCompatTestReceipt> {
  const manifest = row.manifest as PluginManifest
  const entryName = manifest.dashboard?.pages?.entry
  if (!row.enabled) {
    throw new HttpError(400, "Plugin is disabled", "plugin_disabled")
  }
  if (!entryName || !pluginUsesServerFramework(row)) {
    throw new HttpError(
      400,
      "Plugin does not use @open-bot/plugin-server",
      "compat_unsupported",
    )
  }
  const runKey = `${userId}:${row.pluginId}`
  const existingRun = activePluginRuns.get(runKey)
  if (existingRun) return existingRun

  const currentCount = userInFlightCounts.get(userId) ?? 0
  if (currentCount >= MAX_CONCURRENT_COMPAT_PER_USER) {
    throw new HttpError(
      429,
      "Too many compatibility tests running concurrently — wait a moment and retry",
      "compat_rate_limited",
    )
  }

  const runPromise = (async (): Promise<PluginCompatTestReceipt> => {
    const phaseFn = ops.desktopPhase ?? desktopPhase
    if ((await phaseFn(userId)) !== "running") {
      throw new HttpError(503, "Desktop is not running", "desktop_not_running")
    }
    const frameworkVersion = await probeDesktopFrameworkVersion(userId, ops)
    if (!frameworkVersion) {
      throw new HttpError(
        503,
        "Desktop image does not include the plugin compatibility test runner yet",
        "compat_unavailable",
      )
    }

    const localRoot =
      row.source === "local" && row.localPath
        ? (row.applied.review?.snapshot ?? row.localPath)
        : null
    const files = manifest.files ?? []
    const entryDecl = files.find((f) => f.name === entryName)
    const script = buildCompatTestScript({
      pluginId: row.pluginId,
      entryName,
      entrySource: entryDecl?.source ?? null,
      localRoot,
      declaredSources: files.map((f) => f.source),
    })

    const exec = ops.execUser ?? opencodeExec
    const res = await exec(userId, ["sh", "-c", script], EXEC_TIMEOUT_MS).catch(
      (error: unknown) => ({
        code: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : "compat exec failed",
      }),
    )

    const receipt = parseCompatReceipt(
      res.stdout,
      res.stderr,
      res.code,
      frameworkVersion,
      row.version,
    )

    const saved = db.setInstalledPluginCompatTest(
      userId,
      row.pluginId,
      {
        rowId: row.id,
        version: row.version,
        reviewRevision: row.applied.review?.revision ?? null,
      },
      receipt,
    )
    if (saved) {
      hub?.emit(userId, { type: "plugins.changed" })
    }
    return receipt
  })()

  activePluginRuns.set(runKey, runPromise)
  userInFlightCounts.set(userId, currentCount + 1)
  try {
    return await runPromise
  } finally {
    if (activePluginRuns.get(runKey) === runPromise) {
      activePluginRuns.delete(runKey)
    }
    const nextCount = (userInFlightCounts.get(userId) ?? 1) - 1
    if (nextCount <= 0) userInFlightCounts.delete(userId)
    else userInFlightCounts.set(userId, nextCount)
  }
}

/**
 * Serialized, non-blocking per-user sweep run inside the long-lived control
 * server (never inside short-lived recycle.ts). Never wakes sleeping desktops
 * and skips un-updated desktop images silently with a cooldown.
 */
export function schedulePluginCompatSweep(
  db: Db,
  userId: string,
  hub?: Pick<EventHub, "emit">,
  ops: CompatExecOps = {},
): Promise<void> {
  if (activeSweeps.has(userId)) return Promise.resolve()
  const blockedUntil = unavailableUntil.get(userId) ?? 0
  if (Date.now() < blockedUntil) return Promise.resolve()

  const candidates = db
    .installedPlugins(userId)
    .filter((row) => row.enabled && pluginUsesServerFramework(row))
  if (candidates.length === 0) return Promise.resolve()

  activeSweeps.add(userId)
  return (async () => {
    try {
      const phaseFn = ops.desktopPhase ?? desktopPhase
      if ((await phaseFn(userId)) !== "running") return
      const frameworkVersion = await probeDesktopFrameworkVersion(userId, ops)
      if (!frameworkVersion) {
        unavailableUntil.set(userId, Date.now() + UNAVAILABLE_COOLDOWN_MS)
        return
      }
      unavailableUntil.delete(userId)

      for (const candidate of candidates) {
        const fresh = db.installedPlugin(userId, candidate.pluginId)
        if (!fresh || !fresh.enabled || !pluginUsesServerFramework(fresh)) {
          continue
        }
        const prev = fresh.applied.compatTest
        if (
          prev &&
          prev.frameworkVersion === frameworkVersion &&
          prev.pluginVersion === fresh.version
        ) {
          continue
        }
        await runPluginCompatTest(db, userId, fresh, hub, ops).catch(() => {
          // Non-fatal: never interrupt desktop or subsequent plugin checks.
        })
      }
    } finally {
      activeSweeps.delete(userId)
    }
  })()
}
