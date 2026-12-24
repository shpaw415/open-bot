export type Fields = Record<string, string | number | boolean>
export type Metadata = Map<string, Fields>
export type Probe = { refs: string[]; metadata: Metadata }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

// Never fingerprint arbitrary options, headers or variant payloads.
export function modelFields(value: unknown): Fields {
  const out: Fields = {}
  if (!record(value)) return out
  for (const key of ["name", "status", "family"]) {
    const text = value[key]
    if (typeof text === "string" && text.trim())
      out[key] = text.trim().replace(/\s+/g, " ")
  }
  if (record(value.limit)) {
    for (const key of ["context", "input", "output"]) {
      const n = value.limit[key]
      if (typeof n === "number" && Number.isSafeInteger(n) && n > 0)
        out[key] = n
    }
  }
  if (record(value.capabilities)) {
    for (const key of ["reasoning", "attachment", "toolcall"]) {
      const flag = value.capabilities[key]
      if (typeof flag === "boolean") out[key] = flag
    }
  }
  if (record(value.variants) && Object.values(value.variants).every(record))
    out.variants = JSON.stringify(Object.keys(value.variants).sort())
  return out
}

// `models --verbose` emits alternating ref and pretty-printed JSON blocks.
// Reject the entire listing on truncation or mixed identities.
export function verboseCatalog(stdout: string, provider: string): Probe | null {
  const metadata: Metadata = new Map()
  const lines = stdout.trim().split(/\r?\n/)
  for (let i = 0; i < lines.length;) {
    const ref = lines[i++]!.trim()
    if (!ref) continue
    if (!ref.startsWith(provider + "/") || /\s/.test(ref) || metadata.has(ref))
      return null
    const start = i
    while (i < lines.length && !/^(?:\{.*)?\}\s*$/.test(lines[i]!)) i++
    if (i === lines.length) return null
    try {
      const row = JSON.parse(lines.slice(start, ++i).join("\n"))
      if (
        row?.providerID !== provider ||
        typeof row.id !== "string" ||
        !row.id ||
        `${provider}/${row.id}` !== ref
      )
        return null
      metadata.set(ref, modelFields(row))
    } catch {
      return null
    }
  }
  return metadata.size ? { refs: [...metadata.keys()], metadata } : null
}

type Exec = (
  user: string,
  args: string[],
  timeout: number,
) => Promise<{ code: number; stdout: string }>

export function catalogCommands(exec: Exec) {
  async function run(user: string, seconds: number, ...args: string[]) {
    const result = await exec(
      user,
      ["timeout", "-k", "3", String(seconds), ...args],
      (seconds + 5) * 1000,
    ).catch(() => null)
    return result?.code === 0 ? result.stdout : null
  }
  return {
    async prepare(user: string, providers: string[], current = () => true) {
      const bridge = providers.filter((id) =>
        ["muse-code", "codex", "antigravity"].includes(id),
      )
      const unavailable = new Set(bridge)
      if (bridge.length) {
        const receipt = await run(
          user,
          90,
          "bun",
          "/opt/open-bot/cli-bridge/refresh-models.ts",
          ...bridge,
        )
        if (!current()) return new Set(providers)
        const lines = new Set(receipt?.split(/\r?\n/))
        for (const id of bridge)
          if (lines.has(`refreshed:${id}`)) unavailable.delete(id)
      }
      // Bridge catalogs come from config, independently of models.dev.
      const remote = providers.filter(
        (id) => !bridge.includes(id) && id !== "claude-code",
      )
      if (!remote.length) return unavailable
      if ((await run(user, 60, "opencode", "models", "--refresh")) === null) {
        for (const id of remote) unavailable.add(id)
      } else if (providers.includes("cloudflare-workers-ai")) {
        if (!current()) return new Set(providers)
        // Probe the same limits that the new daemon will serve. Older desktop
        // images keep their original override until they are rebuilt.
        const path = "/opt/open-bot/workers-ai-limits.ts"
        if (await run(user, 10, "sh", "-c", 'test ! -f "$1" || exec bun "$1"', "sh", path) === null)
          unavailable.add("cloudflare-workers-ai")
      }
      return unavailable
    },
    async probe(user: string, provider: string, current = () => true) {
      if (!/^[\w@][\w@.-]*$/.test(provider)) return null
      const verbose = await run(
        user,
        60,
        "opencode",
        "models",
        provider,
        "--verbose",
      )
      const parsed = verbose && verboseCatalog(verbose, provider)
      if (parsed) return parsed
      if (!current()) return null
      const plain = await run(user, 60, "opencode", "models", provider)
      const refs = plain?.trim().split(/\s*\n\s*/)
      return refs?.every(
        (ref) =>
          ref.startsWith(provider + "/") &&
          ref.length > provider.length + 1 &&
          !/\s/.test(ref),
      )
        ? refs
        : null
    },
  }
}
