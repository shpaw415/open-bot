// Codex merges thread/start overrides into its native configuration. Omission
// leaves an inherited server active and a dotted key splits a literal name.
// Keep the overrides local to this thread. Never edit the user's config.
import { isDeepStrictEqual } from "node:util"
import type { AcpClient } from "./acp"
import { bridgeMcpServers, type McpServerShape } from "./providers"
import type { SessionOpenOptions } from "./session"

function serverConfig(server: McpServerShape) {
  if (server.kind === "http")
    return {
      url: server.url,
      ...(Object.keys(server.headers).length
        ? { http_headers: server.headers }
        : {}),
    }
  return {
    command: server.command,
    ...(server.args.length ? { args: server.args } : {}),
    ...(Object.keys(server.env).length ? { env: server.env } : {}),
  }
}

function isMap(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function skillOverrides(
  catalog: unknown,
  allowed: string[],
  cwd: string,
  existing: unknown,
) {
  const invalid = new Error(
    "Codex could not verify this persona's skill catalog",
  )
  if (!isMap(catalog) || !Array.isArray(catalog.data)) throw invalid
  const listing = catalog.data.find((row) => row?.cwd === cwd)
  if (!Array.isArray(listing?.skills)) throw invalid

  // skills.config replaces an array, so retain the user's own disabled
  // entries, including ones which are absent from today's inventory.
  const overrides = new Map<string, boolean>()
  if (existing != null) {
    if (!isMap(existing) || !Array.isArray(existing.config)) throw invalid
    for (const rule of existing.config) {
      if (typeof rule?.path !== "string" || typeof rule.enabled !== "boolean")
        throw invalid
      overrides.set(rule.path, rule.enabled)
    }
  }
  const keep = new Set(allowed)
  for (const skill of listing.skills) {
    if (
      typeof skill?.name !== "string" ||
      typeof skill.path !== "string" ||
      !skill.path.startsWith("/") ||
      typeof skill.enabled !== "boolean"
    )
      throw invalid
    if (!skill.enabled || !keep.has(skill.name))
      overrides.set(skill.path, false)
  }
  return Array.from(overrides, ([path, enabled]) => ({ path, enabled }))
}

export async function codexThreadConfig(
  client: Pick<AcpClient, "request">,
  opts: SessionOpenOptions,
  timeoutMs: number,
) {
  const { cwd, scope } = opts
  const servers = new Map<string, unknown>(
    Object.entries(bridgeMcpServers(opts.config, opts.env, scope?.mcp)).map(
      ([name, server]) => [name, serverConfig(server)] as const,
    ),
  )
  const config: Record<string, unknown> = {}
  if (servers.size || scope?.mcp != null || scope?.skills != null) {
    const invalid = new Error(
      "Codex could not verify this persona's configuration",
    )
    const [read, catalog] = await Promise.all([
      client.request("config/read", { cwd }, { timeoutMs }),
      scope?.skills != null
        ? client.request(
            "skills/list",
            { cwds: [cwd], forceReload: true },
            { timeoutMs },
          )
        : null,
    ]).catch(() => {
      // Native diagnostics can include config excerpts with credentials.
      throw invalid
    })
    if (!isMap(read) || !isMap(read.config)) throw invalid
    const native = read.config
    if (servers.size || scope?.mcp != null) {
      if (!isMap(native.mcp_servers)) throw invalid
      for (const name of Object.keys(native.mcp_servers)) {
        // Merging an unrelated command, environment or headers into a
        // desktop server could send its credentials to the wrong target.
        if (servers.has(name))
          throw new Error(
            "A native Codex MCP server conflicts with a desktop server",
          )
        if (scope?.mcp != null) servers.set(name, { enabled: false })
      }
    }
    if (scope?.mcp != null) {
      // Codex apps and native Codex plugins also supply MCP servers.
      // Only the desktop registry participates in a persona allowlist.
      config.features = { apps: false }
      if (native.plugins != null && !isMap(native.plugins)) throw invalid
      const plugins = Object.keys(native.plugins ?? {})
      if (plugins.length)
        config.plugins = Object.fromEntries(
          plugins.map((name) => [name, { enabled: false }]),
        )
    }
    if (scope?.skills != null)
      config.skills = {
        config: skillOverrides(catalog, scope.skills, cwd, native.skills),
      }
  }
  if (servers.size) config.mcp_servers = Object.fromEntries(servers)
  return config
}

// Codex can discover newly installed skills between turns. Its disable
// rules name individual files, so a new denied path needs a fresh thread.
// Compare the overrides in memory. Never log or persist server credentials.
export function codexCanContinue(
  client: Pick<AcpClient, "request">,
  opts: SessionOpenOptions,
  timeoutMs: number,
  initial: Record<string, unknown>,
) {
  if (
    opts.scope?.skills == null &&
    opts.scope?.mcp == null &&
    !initial.mcp_servers
  )
    return undefined
  return async () => {
    try {
      const next = await codexThreadConfig(client, opts, timeoutMs)
      return isDeepStrictEqual(initial, next)
    } catch {
      // Reopen and revalidate before sending any more input.
      return false
    }
  }
}
