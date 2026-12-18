/**
 * Sandboxed zero-port compatibility test runner for @open-bot/plugin-server
 * plugins. Built into /opt/open-bot/plugin-compat-test.js with
 * `--external=@open-bot/plugin-server` so it shares the host runtime module
 * instance and Symbol.for(...) registries with the staged plugin under test.
 */
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  COMPAT_CAPTURE_SYMBOL,
  isPluginServerDefinition,
  type PluginServerDefinition,
  SERVER_FRAMEWORK_VERSION,
  verifyPluginServer,
} from "@open-bot/plugin-server"

export const COMPAT_RECEIPT_PREFIX = "__OB_COMPAT_RECEIPT__:"
const MAX_RECEIPT_BYTES = 8 * 1024

export type CompatRunnerOutput = {
  ok: boolean
  frameworkVersion: string
  checks: { name: string; ok: boolean; error?: string }[]
  durationMs: number
  error?: string
}

function findDefinition(
  mod: Record<string, unknown>,
): PluginServerDefinition | null {
  const captured = (globalThis as Record<symbol, unknown>)[
    COMPAT_CAPTURE_SYMBOL
  ]
  if (isPluginServerDefinition(captured)) return captured
  if (isPluginServerDefinition(mod.app)) return mod.app
  if (isPluginServerDefinition(mod.default)) return mod.default
  for (const value of Object.values(mod)) {
    if (isPluginServerDefinition(value)) return value
  }
  return null
}

function truncateReceipt(report: CompatRunnerOutput): string {
  const encode = (r: CompatRunnerOutput) =>
    `${COMPAT_RECEIPT_PREFIX}${JSON.stringify(r)}`
  let line = encode(report)
  if (Buffer.byteLength(line) <= MAX_RECEIPT_BYTES) return line
  const compact: CompatRunnerOutput = {
    ok: report.ok,
    frameworkVersion: report.frameworkVersion,
    durationMs: report.durationMs,
    checks: report.checks.slice(0, 32).map((c) => ({
      name: c.name.slice(0, 80),
      ok: c.ok,
      ...(c.error ? { error: c.error.slice(0, 160) } : {}),
    })),
    ...(report.error ? { error: report.error.slice(0, 240) } : {}),
  }
  line = encode(compact)
  if (Buffer.byteLength(line) <= MAX_RECEIPT_BYTES) return line
  return encode({
    ok: report.ok,
    frameworkVersion: report.frameworkVersion,
    durationMs: report.durationMs,
    checks: [],
    error: (report.error ?? "compat test receipt truncated").slice(0, 240),
  })
}

export async function runCompatTestFile(
  entryPath: string,
  pluginId?: string,
): Promise<CompatRunnerOutput> {
  const startedAt = Date.now()
  const store = globalThis as Record<symbol, unknown>
  delete store[COMPAT_CAPTURE_SYMBOL]
  const prevCompat = process.env.OPEN_BOT_PLUGIN_COMPAT_MODE
  process.env.OPEN_BOT_PLUGIN_COMPAT_MODE = "1"

  try {
    const abs = resolve(entryPath)
    const mod = (await import(pathToFileURL(abs).href)) as Record<
      string,
      unknown
    >
    const definition = findDefinition(mod)
    if (!definition) {
      return {
        ok: false,
        frameworkVersion: SERVER_FRAMEWORK_VERSION,
        checks: [],
        durationMs: Date.now() - startedAt,
        error:
          "No definePluginServer()/servePlugin() export was found in plugin entry",
      }
    }
    const report = await verifyPluginServer(definition, {
      pluginId: pluginId || undefined,
    })
    return report
  } catch (error) {
    return {
      ok: false,
      frameworkVersion: SERVER_FRAMEWORK_VERSION,
      checks: [],
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    if (prevCompat === undefined) delete process.env.OPEN_BOT_PLUGIN_COMPAT_MODE
    else process.env.OPEN_BOT_PLUGIN_COMPAT_MODE = prevCompat
    delete store[COMPAT_CAPTURE_SYMBOL]
  }
}

if (import.meta.main) {
  const origWrite = process.stdout.write.bind(process.stdout)
  // Redirect console.log -> stderr so plugin startup logs never corrupt stdout JSON.
  console.log = (...args: unknown[]) => console.error(...args)

  const entry = process.argv[2]
  const pluginId = process.argv[3]
  if (!entry) {
    origWrite(
      `${truncateReceipt({
        ok: false,
        frameworkVersion: SERVER_FRAMEWORK_VERSION,
        checks: [],
        durationMs: 0,
        error: "usage: plugin-compat-test <entry> [pluginId]",
      })}\n`,
    )
    process.exit(2)
  }

  const result = await runCompatTestFile(entry, pluginId)
  origWrite(`${truncateReceipt(result)}\n`)
  // Explicit exit ensures dangling module-level intervals never hit ob-sandbox timeout.
  process.exit(result.ok ? 0 : 1)
}
