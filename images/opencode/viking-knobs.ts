// Checks the keys open-bot writes into ovcli.conf's `plugin` section against
// the knobs of the OpenViking plugin actually installed on this desktop
// (#165).
//
// The plugin stopped reading ~/.config/opencode/openviking-config.json and
// takes its settings from that section (flat knob names) or from OPENVIKING_*.
// A key it does not know is ignored in silence: that is how the seed's recall
// bounds went unapplied without anyone noticing. This never blocks a boot —
// it prints one line and exits 0.
//
//   bun /opt/open-bot/viking-knobs.ts          wait for the plugin, then check
//   bun /opt/open-bot/viking-knobs.ts --once   check now; report if absent
//
// A knob can be declared and still not be applied: `recallQueryFilters` is in
// plugin 2026.10.14's schema and no recall path reads it. Knowing a key is
// not enough to say it works, so the line names the keys that were verified
// unapplied in a version at or below the one installed.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const WAIT_MS = 30 * 60_000
const POLL_MS = 20_000

// Key -> the first plugin version known to apply it. A key listed here is
// reported as unapplied while the installed version sorts at or below the
// version just before it; verified from the plugin's source, by hand.
export const APPLIED_FROM: Record<string, string> = {
  recallQueryFilters: "2026.11.1",
}

export function unknownKnobs(
  written: Record<string, unknown>,
  knobs: Iterable<string>,
): string[] {
  const known = new Set(knobs)
  return Object.keys(written)
    .filter((key) => !known.has(key))
    .sort()
}

function versionParts(version: string): number[] {
  return version
    .split(".")
    .map((part) => Number(/^\d+$/.test(part) ? part : NaN))
}

// Calendar versions (`2026.10.14`); anything unparsable compares as unknown.
export function versionBelow(installed: string, floor: string): boolean {
  const left = versionParts(installed)
  const right = versionParts(floor)
  if (left.some(Number.isNaN) || right.some(Number.isNaN)) return false
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const a = left[index] ?? 0
    const b = right[index] ?? 0
    if (a !== b) return a < b
  }
  return false
}

export function unappliedKnobs(
  written: Record<string, unknown>,
  installedVersion: string,
): string[] {
  return Object.keys(written)
    .filter((key) => {
      const floor = APPLIED_FROM[key]
      return floor !== undefined && versionBelow(installedVersion, floor)
    })
    .sort()
}

// opencode's cache nests a scoped package: packages/@openviking/<name>@<version>.
// The flat spelling is accepted too, so a layout change is reported, not missed.
export function pluginDirs(home: string): string[] {
  const bundled = "/opt/open-bot/viking-v1/node_modules/@openviking/opencode-plugin"
  if (home === "/home/agent" && existsSync(bundled)) return [bundled]
  const packages = join(home, ".cache/opencode/packages")
  if (!existsSync(packages)) return []
  return [join(packages, "@openviking"), packages]
    .flatMap((scope) => {
      if (!existsSync(scope)) return []
      return readdirSync(scope)
        .filter((name) => name.startsWith("opencode-plugin@"))
        .map((name) =>
          join(scope, name, "node_modules/@openviking/opencode-plugin"),
        )
    })
    .filter((dir) => existsSync(join(dir, "lib/shared/config-schema.mjs")))
}

async function check(dir: string, conf: Record<string, unknown>) {
  const schema = (await import(join(dir, "lib/shared/config-schema.mjs"))) as {
    KNOBS?: { name: string }[]
  }
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    version?: string
  }
  const written = (conf.plugin ?? {}) as Record<string, unknown>
  const version = pkg.version ?? "unknown"
  return {
    version,
    written: Object.keys(written).sort(),
    unknown: unknownKnobs(
      written,
      (schema.KNOBS ?? []).map((knob) => knob.name),
    ),
    unapplied: unappliedKnobs(written, version),
  }
}

export async function report(home: string, waitMs: number): Promise<string> {
  const prefix = "openviking plugin knobs:"
  const confPath = join(home, ".openviking/ovcli.conf")
  if (!existsSync(confPath)) return `${prefix} no ovcli.conf was written`
  let conf: Record<string, unknown>
  try {
    conf = JSON.parse(readFileSync(confPath, "utf8")) as Record<string, unknown>
  } catch {
    return `${prefix} ovcli.conf is not JSON — nothing checked`
  }
  const deadline = Date.now() + waitMs
  for (;;) {
    const dirs = pluginDirs(home)
    if (dirs.length > 0) {
      try {
        const lines = []
        for (const dir of dirs) {
          const result = await check(dir, conf)
          lines.push(
            `${prefix} ${result.written.length} written, ${result.unknown.length} unknown to plugin ${result.version}` +
              (result.unknown.length
                ? ` — ignored by it: ${result.unknown.join(", ")}`
                : "") +
              (result.unapplied.length
                ? `; declared but not applied by ${result.version}: ${result.unapplied.join(", ")}`
                : ""),
          )
        }
        return lines.join("\n")
      } catch (error) {
        return `${prefix} could not read the installed plugin's schema (${
          error instanceof Error ? error.message : String(error)
        })`
      }
    }
    const left = deadline - Date.now()
    if (left <= 0)
      return `${prefix} the plugin is not installed yet, nothing checked`
    await Bun.sleep(Math.min(POLL_MS, left))
  }
}

if (import.meta.main) {
  const once = process.argv.includes("--once")
  console.log(
    await report(process.env.HOME ?? "/home/agent", once ? 0 : WAIT_MS),
  )
}
