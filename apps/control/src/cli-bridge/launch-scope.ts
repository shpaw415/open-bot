// Per-process scope only. Two conversations can use different personas in
// the same desktop, so never edit the CLI's own settings or skill directories.
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { PersonaScope } from "./providers"

type Env = Record<string, string | undefined>

// When native discovery is off, expose only the desktop's allowed files.
// This curates the catalog. It does not isolate the desktop filesystem.
export function skillFilePrompt(
  prompt: string,
  root: string,
  allowed: string[] | null | undefined,
) {
  if (allowed == null) return prompt
  const names = allowed.filter(
    (name) =>
      /^[a-z0-9_-][a-z0-9._-]*$/i.test(name) &&
      existsSync(join(root, name, "SKILL.md")),
  )
  const hint = names.length
    ? `Load a permitted desktop skill with your file reader at ${root}/<name>/SKILL.md. Available names are ${names.join(", ")}.`
    : "No desktop skill files are available to this personality."
  return [prompt, hint].filter(Boolean).join("\n\n")
}

// Claude Code 2.1.287 still lists descriptions in the model input when
// Skill(name) is denied. Disable discovery and supply a scoped file index.
export function claudeScope(prompt: string, env: Env, scope?: PersonaScope) {
  const args: string[] = []
  if (scope?.mcp != null) args.push("--strict-mcp-config")
  if (scope?.skills != null) args.push("--disable-slash-commands")
  return {
    args,
    prompt: skillFilePrompt(
      prompt,
      join(env.HOME || "/home/agent", ".claude/skills"),
      scope?.skills,
    ),
  }
}

// Muse's skill/setActivation writes user settings. Its -c override lives
// only as long as serve/exec. The map replaces prior activations, so keep
// off and user-invocable-only on entries that the persona permits.
function museActivation(rows: unknown[], cwd: string, allowed: string[]) {
  const keep = new Set(allowed)
  const user: Record<string, string> = Object.create(null)
  const project: Record<string, string> = Object.create(null)
  const bundled: Record<string, string> = Object.create(null)
  const plugin: Record<string, string> = Object.create(null)
  for (const value of rows) {
    const row = value as Record<string, unknown> | null
    if (
      typeof row?.name !== "string" ||
      typeof row.id !== "string" ||
      typeof row.path !== "string" ||
      !["on", "off", "user-invocable-only"].includes(String(row.activation))
    )
      throw new Error("Muse returned an invalid skill entry")
    const activation = keep.has(row.name) ? String(row.activation) : "off"
    if (activation === "on") continue
    if (row.scope === "user") user[row.path] = activation
    else if (row.scope === "project") project[row.path] = activation
    else if (row.scope === "bundled") bundled[row.id] = activation
    else if (row.scope === "plugin") plugin[row.id] = activation
    else throw new Error("Muse returned an unknown skill scope")
  }
  return { user, projects: { [cwd]: project }, bundled, plugin }
}

async function museInventory(
  bin: string,
  cwd: string,
  env: Env,
  kind: "skills" | "mcp",
): Promise<unknown[]> {
  const args = [bin, kind, "list", "--json"]
  if (kind === "skills") args.push("--trust-workspace")
  try {
    const proc = Bun.spawn({
      cmd: args,
      cwd,
      env: env as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 10_000,
    })
    const [code, result] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).json(),
    ])
    const rows = (result as Record<string, unknown>)?.[
      kind === "skills" ? "skills" : "servers"
    ]
    if (code === 0 && Array.isArray(rows)) return rows
  } catch {
    // Do not pass settings, paths or secret values back to the model.
  }
  throw new Error(`Muse could not verify the personality's ${kind} catalog`)
}

export async function museScopeArgs(
  bin: string,
  cwd: string,
  env: Env,
  scope?: PersonaScope,
) {
  if (scope?.mcp != null) {
    // Session servers are additive. Muse refuses -c overrides of native
    // servers as reserved. A project .mcp.json can be absent from the
    // offline listing and become active only when serve trusts the cwd.
    const native = await museInventory(bin, cwd, env, "mcp")
    if (
      native.some(
        (entry) => (entry as { enabled?: boolean })?.enabled !== false,
      ) ||
      existsSync(join(cwd, ".mcp.json"))
    )
      throw new Error(
        "Muse cannot isolate native MCP servers for this personality. Configure those servers in OpenCode instead.",
      )
  }
  if (scope?.skills == null) return []
  const rows = await museInventory(bin, cwd, env, "skills")
  const activation = museActivation(rows, cwd, scope.skills)
  return ["-c", `skills.activation=${JSON.stringify(activation)}`]
}
