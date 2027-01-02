import { createHash } from "node:crypto"
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs"
import {
  checkoutSlug,
  type DraftFacts,
  type EffectKey,
  type Inspection,
  type PermissionKey,
} from "../packages/plugin-kit/src/creator-capabilities"
import {
  MANIFEST_FILE,
  MAX_MANIFEST_BYTES,
  type PluginManifest,
  pageLifecycle,
  parsePluginManifest,
} from "../packages/plugin-kit/src/manifest"
import { inspectIntents } from "./plugin-capability-intents"

class MissingCheckout extends Error {}

function canonicalItem(item: unknown) {
  return JSON.stringify(item, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return value
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, value[k]]),
    )
  })
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export function describeDraft(m: PluginManifest): DraftFacts {
  const p = m.permissions ?? {},
    d = m.dashboard ?? {}
  const access: DraftFacts["access"] = {},
    effects: DraftFacts["effects"] = {},
    features: DraftFacts["features"] = {},
    revisions: DraftFacts["revisions"] = {}
  for (const k of [
    "voice",
    "desktopShare",
    "desktopTools",
    "notifications",
    "opencode",
    "presence",
    "modals",
  ] as const)
    if (p[k]) access[k] = 1
  for (const key of p.projects ?? []) access[`projects.${key}`] = 1
  for (const key of p.providerAccounts ?? [])
    access[`providerAccounts.${key}`] = 1
  for (const key of p.ai ?? []) access[`ai.${key}`] = 1
  for (const key of p.dashboardActions ?? []) access[key] = 1
  if (p.uiControl) access[`uiControl.${p.uiControl}`] = 1
  for (const flag of ["read", "modify", "cancel", "stream"] as const)
    if (p.messages?.[flag]) access[`messages.${flag}`] = 1
  const tracked = (key: PermissionKey | EffectKey, items: unknown[]) => {
    if (items.length) revisions[key] = digest(items.map(canonicalItem).sort())
    return items.length
  }
  for (const key of ["vaultRead", "vaultCreate"] as const)
    if (p[key]?.length) access[key] = tracked(key, p[key])
  function effect(key: EffectKey, n: number | boolean | undefined) {
    if (n) effects[key] = Number(n)
  }
  effect("setup", tracked("setup", m.setup?.commands ?? []))
  effect("uninstall", tracked("uninstall", m.setup?.uninstall ?? []))
  effect("messageEvents", tracked("messageEvents", p.messages?.events ?? []))
  effect("cron", tracked("cron", m.cron ?? []))
  effect("hooks", tracked("hooks", m.hooks ?? []))
  effect("providers", tracked("providers", m.providers ?? []))
  effect("imports", tracked("imports", m.services?.imports ?? []))
  effect("exports", tracked("exports", m.services?.exports ?? []))
  effect("tools", tracked("tools", m.tools ?? []))
  effect("renderers", m.chat?.renderers.length)
  effect(
    "threadImages",
    d.actions?.some((a) => a.threadImages),
  )
  effect(
    "threadContext",
    d.actions?.some((a) => a.context?.length),
  )
  effect(
    "threadBadge",
    d.actions?.some((a) => !!a.badge && !!a.context?.includes("thread")),
  )
  effect("commandEndpoints", d.commands?.filter((c) => c.endpoint).length)
  effect(
    "agentRequests",
    d.actions?.some((a) => a.agentRequests),
  )
  effect(
    "lockedModals",
    d.modals?.some((a) => a.dismissible === false),
  )
  effect(
    "shareText",
    d.contributions?.some(
      (c) => c.slot === "message.actions" || c.slot === "selection.actions",
    ),
  )
  effect(
    "shareCard",
    m.textbox?.renderers?.some((r) => r.commands?.length),
  )
  effect("agentInstructions", !!m.opencode?.agentsMd)
  effect("agentExtensions", !!m.opencode)
  effect(
    "agentTools",
    tracked("agentTools", Object.entries(m.opencode?.agentTools ?? {})),
  )
  effect("mcp", tracked("mcp", Object.entries(m.opencode?.mcp ?? {})))
  effect("agentPlugins", tracked("agentPlugins", m.opencode?.plugin ?? []))
  for (const key of d.resources ?? []) effect(key, true)
  effect("alwaysOn", pageLifecycle(d.pages).alwaysOn)
  if (d.pages?.public) {
    if (d.pages.publicRoutes)
      effect("publicRoutes", tracked("publicRoutes", d.pages.publicRoutes))
    else effect("publicAll", true)
  }
  function feature(
    key: keyof typeof features,
    n: number | boolean | undefined,
  ) {
    if (n) features[key] = Number(n)
  }
  feature("tabs", d.tabs?.length)
  feature("files", m.files?.length)
  feature("react", !!d.pages?.uiRuntime)
  feature(
    "shortcuts",
    (d.commands?.filter((c) => c.shortcut).length ?? 0) +
      (d.nativeCommands?.filter((c) => c.shortcut).length ?? 0),
  )
  feature("pages", !!d.pages)
  feature(
    "commands",
    (d.commands?.length ?? 0) + (d.nativeCommands?.length ?? 0),
  )
  feature("actions", d.actions?.length)
  feature("handlers", d.fileHandlers?.length)
  feature(
    "extensions",
    new Set(d.tabs?.flatMap((t) => t.extensions ?? [])).size,
  )
  feature("database", !!d.database)
  feature("skills", m.skills?.length)
  feature("personas", m.personas?.length)
  feature("agents", Object.keys(m.opencode?.agents ?? {}).length)
  feature("dependencies", Object.keys(m.dependencies ?? {}).length)
  feature(
    "optionalDependencies",
    Object.keys(m.optionalDependencies ?? {}).length,
  )
  feature("textbox", !!m.textbox)
  feature("appearance", !!d.appearance)
  for (const key of [
    "mentions",
    "themes",
    "languages",
    "modals",
    "floating",
    "contributions",
  ] as const)
    feature(key, d[key]?.length)
  const c = m.configuration
  if (c) {
    feature("workflows", c.workflows.length)
    feature(
      "requiredInputs",
      new Set(c.workflows.flatMap((w) => w.settings)).size +
        new Set(c.workflows.flatMap((w) => w.vault)).size +
        new Set(c.workflows.flatMap((w) => w.inputs ?? [])).size,
    )
    feature(
      "optionalInputs",
      c.optionalSettings.length +
        c.optionalVault.length +
        (c.optionalInputs?.length ?? 0),
    )
  } else feature("settings", m.configs?.length)
  return {
    plugin: m.id,
    access,
    effects,
    features,
    revisions,
    incoming: [],
    outgoing: [],
    partial: false,
  }
}

// Linux only. Pin directories component by component. An untrusted checkout
// cannot redirect a later read through a swapped parent, symlink or FIFO.
export function inspectCheckout(
  root: string,
  slug: string,
  linkOnly = false,
): Inspection {
  if (!checkoutSlug.test(slug)) throw Error()
  const fds: number[] = []
  const pinned = new Map<string, string>()
  const checks: [string, string][] = []
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const key = (s: ReturnType<typeof stat>) =>
    [s.dev, s.ino, s.birthtimeNs].join(":")
  function stat(fd: number) {
    return fstatSync(fd, { bigint: true })
  }
  function directory(path: string) {
    // Reuse the first handle for siblings. A later lookup by pathname
    // must never switch an in-progress scan to a replacement directory.
    const existing = pinned.get(path)
    if (existing) return existing
    const fd = openSync(path, flags | constants.O_DIRECTORY)
    fds.push(fd)
    checks.push([path, key(stat(fd))])
    const handle = `/proc/self/fd/${fd}`
    pinned.set(path, handle)
    return handle
  }
  const stamp = (s: ReturnType<typeof stat>) =>
    [key(s), s.size, s.mtimeNs, s.ctimeNs].join(":")
  function read(base: string, source: string, max: number) {
    const parts = source.split("/")
    if (
      parts.length > 24 ||
      parts.some(
        (p) =>
          !p || p === "." || p === ".." || p === "node_modules" || p === ".git",
      )
    )
      throw Error()
    const name = parts.pop()
    if (!name) throw Error()
    for (const part of parts) base = directory(`${base}/${part}`)
    const path = `${base}/${name}`
    const fd = openSync(path, flags)
    try {
      const meta = stat(fd)
      if (!meta.isFile() || meta.nlink !== 1n || meta.size > max) throw Error()
      const bytes = Buffer.alloc(Number(meta.size))
      if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length)
        throw Error()
      checks.push([path, stamp(meta)])
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } finally {
      closeSync(fd)
    }
  }
  try {
    let dir: string
    try {
      dir = directory(`${directory(root)}/${slug}`)
    } catch (e) {
      if (
        ["ENOENT", "ENOTDIR", "ELOOP"].includes(
          (e as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw new MissingCheckout()
      throw e
    }
    const generation = digest(key(stat(fds[1])))
    let facts: DraftFacts | null = null
    let raw: string | undefined
    try {
      raw = read(dir, MANIFEST_FILE, MAX_MANIFEST_BYTES)
    } catch (error) {
      // For an existing link, return only the verified directory identity.
      // A replacement with no readable manifest must still retire old facts.
      if (linkOnly) throw error
    }
    if (!linkOnly && raw !== undefined) {
      const parsed = parsePluginManifest(raw, "author")
      if (parsed.ok && !parsed.manifest.worker) {
        const m = parsed.manifest
        facts = describeDraft(m)
        const react = m.dashboard?.pages?.uiRuntime === "react-v1"
        const sourceFile = react ? /\.tsx?$/ : /\.[cm]?[jt]sx?$/i
        const files = new Map<string, string | undefined>()
        let remaining = 2 * 1024 * 1024,
          attempts = 0
        if (m.dashboard?.tabs?.some((t) => t.kind === "app"))
          for (const f of m.files ?? []) {
            if (
              !sourceFile.test(f.source) ||
              f.exec !== false ||
              f.name === m.dashboard.pages?.entry
            )
              continue
            // Resolve against eligible declarations, even if a file cannot
            // be read. Never fall back to a lower-priority module's spec.
            files.set(f.source, undefined)
            if (f.vendored || ++attempts > 48 || remaining <= 0) {
              facts.partial = true
              continue
            }
            try {
              const text = read(dir, f.source, Math.min(remaining, 512 * 1024))
              remaining -= Buffer.byteLength(text)
              files.set(f.source, text)
            } catch {
              facts.partial = true
            }
          }
        const intents = inspectIntents(files, react)
        facts = {
          ...facts,
          ...intents,
          partial: facts.partial || intents.partial,
        }
      }
    }
    for (const [path, expected] of checks) {
      const now = lstatSync(path, { bigint: true })
      if ((now.isDirectory() ? key(now) : stamp(now)) !== expected)
        throw Error()
    }
    return { generation, facts }
  } finally {
    for (const fd of fds.reverse()) closeSync(fd)
  }
}

if (import.meta.main) {
  try {
    const value = JSON.stringify(
      inspectCheckout(
        "/home/agent/plugins-create",
        process.argv[2] ?? "",
        process.argv[3] === "link",
      ),
    )
    if (value.length > 65536) throw Error()
    console.log(value)
  } catch (e) {
    process.exitCode = e instanceof MissingCheckout ? 3 : 1
  }
}
