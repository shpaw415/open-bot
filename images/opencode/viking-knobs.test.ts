import { expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  pluginDirs,
  report,
  unappliedKnobs,
  unknownKnobs,
  versionBelow,
} from "./viking-knobs"

const here = import.meta.dir

// The knob names of @openviking/opencode-plugin 2026.10.14, read from its
// lib/shared/config-schema.mjs. The plugin is not in this repository (opencode
// installs it at first init), so this copy stands in for it at test time; on a
// desktop, viking-knobs.ts reads the installed one.
const KNOBS_2026_10_14 = [
  "enabled",
  "apiKey",
  "accountId",
  "userId",
  "authMode",
  "timeoutMs",
  "mcpEnabled",
  "mcpToolCallTimeoutMs",
  "dataDir",
  "peerId",
  "peerSource",
  "workspacePeer",
  "autoRecall",
  "recallLimit",
  "scoreThreshold",
  "minQueryLength",
  "recallTokenBudget",
  "recallMaxContentChars",
  "recallPreferAbstract",
  "recallPeerScope",
  "recallDedupTurns",
  "recallMaxTokens",
  "recallQueryExpansion",
  "recallTimeoutMs",
  "recallContextTimeoutMs",
  "logRankingDetails",
  "recallLedger",
  "recallQueryFilters",
  "recallExcludeUris",
  "recallCompress",
  "recallCompressModel",
  "recallCompressBaseUrl",
  "recallCompressThinking",
  "recallCompressTimeoutMs",
  "recallCompressDetectOnStartup",
  "recallCompressDetectTimeoutMs",
  "recallCompressDetectTtlMs",
  "recallCompressMinInputChars",
  "recallCompressMaxInputChars",
  "recallCompressMaxBullets",
  "autoCapture",
  "captureMode",
  "captureMaxLength",
  "captureToolMaxChars",
  "captureAssistantTurns",
  "captureLastAssistantOnStop",
  "captureToolResults",
  "captureFilters",
  "captureTimeoutMs",
  "commitTokenThreshold",
  "commitKeepRecentCount",
  "commitTurnThreshold",
  "autoCommitOnCompact",
  "writePathAsync",
  "noAutoInject",
  "profileTokenBudget",
  "resumeContextBudget",
  "resumeArchiveInject",
  "resumeArchiveTokenBudget",
  "resumeArchiveMaxChars",
  "skillExperience",
  "skillExperienceLimit",
  "skillCatalog",
  "skillCatalogTokenBudget",
  "sessionStartMaxBytes",
  "skipSubagentSessions",
  "repoContext",
  "repoContextCacheTtlMs",
  "takeoverEnabled",
  "takeoverTokenThreshold",
  "takeoverKeepRecentTurns",
  "takeoverOverviewBudget",
  "takeoverOverviewPollMs",
  "takeoverOverviewPollMax",
  "bypassSession",
  "bypassSessionPatterns",
  "usageView",
  "usageOutput",
  "debug",
  "debugLogPath",
  "logLevel",
]

// The `plugin` section the entrypoint writes into ovcli.conf.
function writtenSection(): Record<string, unknown> {
  const entrypoint = readFileSync(join(here, "entrypoint.sh"), "utf8")
  const literal = /^ovcli_plugin='(.*)'$/m.exec(entrypoint)
  if (!literal?.[1])
    throw new Error("entrypoint.sh no longer sets ovcli_plugin")
  return JSON.parse(literal[1]) as Record<string, unknown>
}

function fakePlugin(home: string, version: string, names: string[]) {
  const lib = join(
    home,
    ".cache/opencode/packages/@openviking/opencode-plugin@latest/node_modules/@openviking/opencode-plugin/lib/shared",
  )
  mkdirSync(lib, { recursive: true })
  writeFileSync(
    join(lib, "config-schema.mjs"),
    `export const KNOBS = ${JSON.stringify(names.map((name) => ({ name })))}\n`,
  )
  writeFileSync(
    join(lib, "../../package.json"),
    JSON.stringify({ name: "@openviking/opencode-plugin", version }),
  )
}

test("every key written into ovcli.conf is a knob of the plugin open-bot was checked against (#165)", () => {
  const written = Object.keys(writtenSection()).sort()
  expect(written).toEqual([
    "recallDedupTurns",
    "recallLimit",
    "recallMaxTokens",
    "recallQueryFilters",
  ])
  expect(
    unknownKnobs(
      writtenSection(),
      KNOBS_2026_10_14.map((name) => name),
    ),
  ).toEqual([])
  // The bound the unread config file declared, under the name the plugin
  // reads: six hits, not the default ten.
  expect(writtenSection().recallLimit).toBe(6)
})

test("the wake rule drops a prompt that is only a council or teammate wake", () => {
  const [rule] = writtenSection().recallQueryFilters as string[]
  // The plugin's rule syntax: an operator, then the delimiter, then the
  // pattern, then the delimiter again, then flags. The delimiter cannot
  // occur unescaped inside the pattern.
  expect(rule[0]).toBe("d")
  expect(rule[1]).toBe("/")
  const source = rule.slice(2, -1)
  expect(source).not.toContain("/")
  expect(rule.endsWith("/")).toBe(true)
  const pattern = new RegExp(source)
  expect(
    pattern.test("[council: auth-review] All 2 members finished their work."),
  ).toBe(true)
  expect(pattern.test("[teammate] finished: the report is on disk")).toBe(true)
  expect(pattern.test("[teammate update from ses_a] progress")).toBe(true)
  expect(
    pattern.test(
      "[late wake] delayed\n[stale snapshot] changed\n[council: a] finished",
    ),
  ).toBe(true)
  // A user's words, a cron run, and a reply that merely mentions a wake keep
  // their recall.
  for (const kept of [
    "continue the Linked Notes parity work",
    "[cron: daily-report] Summarize yesterday's sales.",
    "thanks — the [teammate] update was wrong, redo it",
  ])
    expect(pattern.test(kept)).toBe(false)
})

test("unknownKnobs names what the plugin ignores, sorted, and nothing else", () => {
  expect(unknownKnobs({ b: 1, a: 2, known: 3 }, ["known"])).toEqual(["a", "b"])
  expect(unknownKnobs({}, ["known"])).toEqual([])
})

test("a knob declared but unapplied is reported for the versions before its fix", () => {
  expect(
    unappliedKnobs({ recallQueryFilters: [], recallLimit: 6 }, "2026.10.14"),
  ).toEqual(["recallQueryFilters"])
  expect(unappliedKnobs({ recallQueryFilters: [] }, "2026.11.1")).toEqual([])
  expect(unappliedKnobs({ recallQueryFilters: [] }, "unknown")).toEqual([])
  expect(versionBelow("2026.10.14", "2026.11.1")).toBe(true)
  expect(versionBelow("2026.11.1", "2026.11.1")).toBe(false)
  expect(versionBelow("2027.1.0", "2026.11.1")).toBe(false)
  expect(versionBelow("not-a-version", "2026.11.1")).toBe(false)
})

test("the check reports what the installed plugin knows, and waits for it otherwise", async () => {
  const home = mkdtempSync(join(tmpdir(), "viking-knobs-"))
  try {
    mkdirSync(join(home, ".openviking"))
    writeFileSync(
      join(home, ".openviking/ovcli.conf"),
      JSON.stringify({
        url: "http://viking:1933",
        api_key: "k",
        // The real section, plus one misspelled key.
        plugin: { ...writtenSection(), recalLimit: 6 },
      }),
    )
    // Not installed yet: `--once` says so instead of waiting.
    expect(await report(home, 0)).toBe(
      "openviking plugin knobs: the plugin is not installed yet, nothing checked",
    )
    fakePlugin(home, "2026.10.14", KNOBS_2026_10_14)
    expect(pluginDirs(home)).toHaveLength(1)
    expect(await report(home, 0)).toBe(
      "openviking plugin knobs: 5 written, 1 unknown to plugin 2026.10.14 — ignored by it: recalLimit; declared but not applied by 2026.10.14: recallQueryFilters",
    )
    // A plugin that applies the rule: the note goes with it.
    fakePlugin(home, "2026.11.1", KNOBS_2026_10_14)
    expect(await report(home, 0)).toBe(
      "openviking plugin knobs: 5 written, 1 unknown to plugin 2026.11.1 — ignored by it: recalLimit",
    )
    // Without a `plugin` section there is nothing to check.
    writeFileSync(
      join(home, ".openviking/ovcli.conf"),
      JSON.stringify({ url: "http://viking:1933", api_key: "k" }),
    )
    expect(await report(home, 0)).toBe(
      "openviking plugin knobs: 0 written, 0 unknown to plugin 2026.11.1",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the script answers for a missing or unreadable config and never fails", async () => {
  const home = mkdtempSync(join(tmpdir(), "viking-knobs-"))
  try {
    const run = async () => {
      const proc = Bun.spawn(["bun", join(here, "viking-knobs.ts"), "--once"], {
        env: { ...process.env, HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [out, code] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ])
      return { out: out.trim(), code }
    }
    expect(await run()).toEqual({
      out: "openviking plugin knobs: no ovcli.conf was written",
      code: 0,
    })
    mkdirSync(join(home, ".openviking"))
    writeFileSync(join(home, ".openviking/ovcli.conf"), "{not json")
    expect(await run()).toEqual({
      out: "openviking plugin knobs: ovcli.conf is not JSON — nothing checked",
      code: 0,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the image ships the check and the entrypoint runs it after writing the config", () => {
  const dockerfile = readFileSync(join(here, "Dockerfile"), "utf8")
  expect(dockerfile).toContain(
    "COPY images/opencode/viking-knobs.ts /opt/open-bot/viking-knobs.ts",
  )
  const entrypoint = readFileSync(join(here, "entrypoint.sh"), "utf8")
  const conf = entrypoint.indexOf(
    "cat > /home/agent/.openviking/ovcli.conf <<EOF",
  )
  const check = entrypoint.indexOf('( run "bun /opt/open-bot/viking-knobs.ts')
  expect(conf).toBeGreaterThan(0)
  // After the config it reads, as agent, in the background, and never fatal.
  expect(check).toBeGreaterThan(conf)
  expect(entrypoint).toContain('viking-knobs.log 2>&1" || true ) &')
  expect(entrypoint).toContain(`"plugin":\${ovcli_plugin}`)
  // The older file stays for a desktop whose cached plugin still reads it.
  expect(entrypoint).toContain("cp /opt/open-bot/seed/openviking-config.json")
})
