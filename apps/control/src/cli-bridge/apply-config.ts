// Entrypoint helper: merge the CLI bridge provider entries into
// ~/.config/opencode/opencode.json. Runs as the agent user on every
// boot; idempotent, preserves every other key.
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { discoverCliModels, rememberedCliModels } from "./antigravity"
import { discoverHarnessModels, rememberedHarnessModels } from "./harness"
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
// The control plane refreshes catalogs on running desktops. Login and
// repair calls still probe immediately, as does boot with a missing cache.
const boot = process.argv.includes("--boot")
const providerIdx = process.argv.indexOf("--provider")
const onlyProvider =
  providerIdx >= 0 && typeof process.argv[providerIdx + 1] === "string"
    ? process.argv[providerIdx + 1]
    : null
const agy = rememberedCliModels(home)
const rememberedHarness = rememberedHarnessModels(home)
const discovered = {
  ...(onlyProvider && onlyProvider !== "antigravity"
    ? agy
    : boot && agy.antigravity
      ? agy
      : discoverCliModels({ home, env: process.env })),
  ...rememberedHarness,
  ...(onlyProvider && onlyProvider !== "codex" && onlyProvider !== "muse-code"
    ? {}
    : await discoverHarnessModels({
        home,
        env: process.env,
        preferCached: boot,
        ...(onlyProvider === "codex" || onlyProvider === "muse-code"
          ? { onlyProvider }
          : {}),
      }).catch(() => ({}))),
}
const merged = mergeCliProviderConfig(config, discovered)
if (process.env.OPEN_BOT_LLM_URL && process.env.OPEN_BOT_LLM_TOKEN) {
  Object.assign(merged.provider, {
    "open-bot-ai": {
      name: "Open-bot AI",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "{env:OPEN_BOT_LLM_URL}", apiKey: "{env:OPEN_BOT_LLM_TOKEN}" },
      // Keep the last live catalog through a reboot. The control plane syncs
      // plan changes after startup and filters unavailable choices on reads.
      models: (merged.provider["open-bot-ai"] as { models?: object } | undefined)?.models ?? {
        "obai-auto": { name: "Auto", tool_call: true, attachment: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: 128000, output: 16384 } },
      },
    },
  })
}
writeFileSync(path, `${JSON.stringify(merged)}\n`)
// Seed every CLI skill root so interactive claude/muse/agy use inside
// the desktop sees the same skills before the first bridged turn.
try {
  syncCliSkills({ home, config: merged })
} catch {
  // per-run sync retries before every chat request
}
