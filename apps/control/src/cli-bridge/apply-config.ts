// Entrypoint helper: merge the CLI bridge provider entries into
// ~/.config/opencode/opencode.json. Runs as the agent user on every
// boot; idempotent, preserves every other key.
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { discoverCliModels } from "./antigravity"
import { discoverHarnessModels } from "./harness"
import { mergeCliProviderConfig } from "./providers"
import { syncCliSkills } from "./server"

const home = process.env.HOME || homedir()
const path =
  process.env.OPEN_BOT_OPENCODE_CONFIG ??
  join(home, ".config", "opencode", "opencode.json")

let config: unknown = {}
try {
  config = JSON.parse(readFileSync(path, "utf8"))
} catch {
  config = {}
}
// A CLI that publishes its own catalog (Antigravity: `agy models`, what
// the signed-in plan can use; Muse and Codex: their session protocols)
// gets that list in opencode.json, so the picker offers what the
// account really has. With no catalog discovered
// or remembered, the entry falls back to the registry list.
const discovered = {
  ...discoverCliModels({ home, env: process.env }),
  ...(await discoverHarnessModels({ home, env: process.env }).catch(
    () => ({}),
  )),
}
const merged = mergeCliProviderConfig(config, discovered)
writeFileSync(path, `${JSON.stringify(merged)}\n`)
// Seed every CLI skill root so interactive claude/muse/agy use inside
// the desktop sees the same skills before the first bridged turn.
try {
  syncCliSkills({ home, config: merged })
} catch {
  // per-run sync retries before every chat request
}
