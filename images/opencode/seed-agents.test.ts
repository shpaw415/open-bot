import { describe, expect, test } from "bun:test"
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentsPath, buildIndex, renderAgents } from "../../scripts/gen-agents"

const seedDir = join(import.meta.dir, "seed")
const agents = readFileSync(agentsPath, "utf8")
const opencode = JSON.parse(
  readFileSync(join(seedDir, "opencode.json"), "utf8"),
) as { instructions: string[]; agent: { build: { prompt: string } } }

function expectTypedCode(prompt: string) {
  expect(prompt).toContain(
    "In every persona, always write code and scripts in a statically typed language",
  )
  expect(prompt).toContain("strict TypeScript")
  expect(prompt).toContain("Rust or Blood for compiled programs")
}

test("every seed skill appears in the generated skills index", () => {
  const index = buildIndex()
  expect(index).toContain("`desktop` — Drive this Linux desktop and hand the screen to the user via VNC")
  expect(index).toContain("`improve` —")
  expect(index).not.toContain("undefined")
})

test("the committed skills index in seed AGENTS.md is fresh", () => {
  expect(renderAgents(agents)).toBe(agents)
})

test("agents route built-in OpenUI to ui and keep plugin sharing optional", () => {
  const read = (path: string) => readFileSync(join(seedDir, "skills", path), "utf8")
  const ui = read("ui/SKILL.md")
  const plugin = read("plugin/chat-renderers.md")
  for (const text of [agents, ui, plugin, read("plugin/SKILL.md"), read("plugin-creator/SKILL.md")])
    expect(text).toContain("https://www.openui.com/")
  expect(agents).toContain("skills/ui/SKILL.md#openui-in-chat")
  expect(buildIndex()).toMatch(/^- `ui` — .*OpenUI.*ob-ask ui/m)
  expect(ui).toContain("## OpenUI in chat")
  expect(ui).toContain("never send you a response or authorize an action")
  expect(plugin).toContain("No plugin is required")
  expect(plugin).toContain("Never click consent for them")
})

test("managed tab shares stay separate from personal device prompts", () => {
  const read = (file: string) => readFileSync(join(seedDir, "skills/desktop", file), "utf8")
  expect(agents).toContain("skills/desktop/tab-sharing.md")
  expect(read("SKILL.md")).toContain("[tab sharing](tab-sharing.md)")
  const guide = read("tab-sharing.md")
  for (const part of [
    "share protect SOURCE_ID RECEIVER_ID",
    "share release SOURCE_ID RECEIVER_ID",
    "ob-vnc --session SESSION --dialog",
    "requesting origin",
    "share.check()",
    "No background recapture",
    "Never restart after denial",
    "owner's device",
    "separate from any viewer",
  ]) expect(guide).toContain(part)
  expect(read("tab-share.js")).toContain("export function createTabShare")
})

test("the build prompt and standing instructions require typed source across personas", () => {
  expect(opencode.instructions).toContain("/home/agent/.config/opencode/AGENTS.md")
  expectTypedCode(opencode.agent.build.prompt)
  expect(opencode.agent.build.prompt).toContain("strict TypeScript for JavaScript targets")
  const rule = agents.split("<!-- skills:auto:start")[0]
  expectTypedCode(rule)
  expect(rule).toContain("inline snippets, one-offs, tools, scheduled jobs and delegated work")
  expect(rule).toContain("requires JavaScript, compile it from TypeScript")
  expect(rule).toContain("Never fall back to untyped source")
  expect(rule).toContain("run the type checker when available and permitted")
})

test("automation and Worker guides keep new logic in TypeScript", () => {
  const read = (file: string) => readFileSync(join(seedDir, "skills", file), "utf8")
  const cron = read("cron/SKILL.md")
  const tools = read("plugin-creator/tools-cron.md")
  const worker = read("worker/create.md")
  const help = Bun.spawnSync(
    ["sh", join(import.meta.dir, "../../scripts/ob-cron.sh"), "--help"],
    { env: { OPEN_BOT_LLM_TOKEN: "unused" } },
  )
  expect(help.exitCode).toBe(0)
  for (const guide of [cron, help.stderr.toString()]) {
    expect(guide).toContain('--script "bun /home/agent/workspace/check-plugin.ts"')
    expect(guide).not.toMatch(/--script [^\n]*\.sh\b/)
  }
  expect(tools).toContain("strict TypeScript")
  expect(tools).not.toMatch(/Plain JS or shell|bash filter/i)
  expect(read("plugin-creator/review.md")).toContain("Require a fix for new untyped logic")
  expect(worker).toContain("strict TypeScript module")
  expect(worker).not.toContain("JS or TS")
})

test("screen handoff replaces the website login tools in all agent guidance", () => {
  const read = (name: string) =>
    readFileSync(join(seedDir, "skills", name, "SKILL.md"), "utf8")
  for (const text of [
    agents, ...["desktop", "passwords", "secret", "apps", "providers", "ui", "ui-control",
      "cron", "council", "thread", "research"].map(read),
  ]) {
    expect(text).not.toMatch(/ob-chrome(?: --session \S+)? (?:login|sign-in|vault)\b|ob-ask (website|sign-in)|connection modal|temporary vault Chrome|login status OPERATION_ID|Connect to \[site\]/i)
  }
  for (const text of [agents, read("desktop")]) {
    expect(text).toContain("![screen](open-bot://screen)")
    expect(text).toContain("VNC")
    expect(text).toContain("credentials")
    expect(text).toContain("already know")
    expect(text).toContain("ob-password request")
    expect(text).toContain("270 seconds")
  }
  expect(read("desktop")).toContain("Stop all input, observation and recording")
  expect(read("ui")).toContain("Never embed a login page")
  expect(read("research")).toContain("public pages only")
  expect(read("ui-control")).toContain("Never use `ob-ui` to inspect")
  for (const name of ["council", "thread"]) {
    expect(read(name)).toContain("original foreground conversation")
    expect(read(name)).toContain("coordinator")
  }
})

test("Passwords is discoverable in everyday skills and teaches the shipped CLI contract", () => {
  const read = (name: string) =>
    readFileSync(join(seedDir, "skills", name, "SKILL.md"), "utf8")
  const everyday = buildIndex().split("### Team, admin & developer")[0]!
  const entry = everyday.split("\n").find(line => line.startsWith("- `passwords` —"))
  expect(entry).toContain("ob-password")
  expect(entry).toContain("explicitly asks")
  for (const name of ["desktop", "secret", "research", "ui"])
    expect(read(name)).toContain("`passwords`")
  for (const name of ["cron", "thread", "council"])
    expect(read(name)).toContain("Never run `ob-password`")

  // Compare the example with actual CLI help without a desktop token or a request.
  const help = Bun.spawnSync(
    [process.execPath, "--no-env-file", join(import.meta.dir, "../../scripts/ob-password.ts"), "--help"],
    { env: {}, stdout: "pipe", stderr: "pipe" },
  )
  expect(help.exitCode).toBe(0)
  expect(help.stderr.toString()).toBe("")
  const usage = help.stdout.toString()
  const command = usage.split("\n")[0]!
  expect(command).toMatch(/^ob-password request --session SESSION --origin https:\/\//)
  const guide = read("passwords")
  expect(guide).toContain("`" + command + "`")
  for (const text of [guide, usage]) {
    for (const term of ["foreground", "trusted consumer", "270 seconds", "four minutes", "username", "password", "VNC"])
      expect(text).toContain(term)
  }
  expect(guide).toContain("Never retry")
  expect(guide).toContain("tool history")
  expect(guide).toContain("`ob-secret`")
  expect(guide).toContain("Bitwarden")
  expect(guide).toContain("1Password")
})

test("plugin setup goes straight to configuration and creation requires verified first use", () => {
  const read = (path: string) => readFileSync(join(seedDir, "skills", path), "utf8")
  const configure = read("plugin/configure.md")
  for (const text of [agents, configure, read("tour/SKILL.md")]) {
    expect(text).toMatch(/skip the help-mode choice/i)
    expect(text).toMatch(/without (making changes|changing anything)/)
  }
  expect(configure).toContain("safe, reversible defaults")
  expect(configure).toContain("one short question")
  expect(configure).toContain("read-only functional check")
  expect(configure).toContain("plugin.store")
  expect(configure).toContain("Only the user fills `vaultRead`")
  for (const guide of [agents, read("secret/SKILL.md"), read("plugin-creator/tools-cron.md")])
    expect(guide).toContain("--request vault/SLUG --session SESSION")
  for (const text of [agents, read("plugin-creator/SKILL.md")]) {
    expect(text).not.toContain("I can help configure it too. Just ask.")
    expect(text).toContain("CLI configuration and verified first use")
    expect(text).toContain("ob-plugin verify")
    expect(text).toContain("plugin/configure.md")
  }
})

test("signup and shared Chrome setup keep separate owner decisions", () => {
  const read = (file: string) => readFileSync(join(seedDir, "skills", file), "utf8")
  const desktop = read("desktop/SKILL.md")
  const secret = read("secret/SKILL.md")
  expect(agents).toContain("Ask once only for the missing email address or sign-up service")
  expect(desktop).toContain("Use the email or sign-up service the user already chose")
  expect(desktop).toContain("leave authentication and consent to the owner")
  expect(desktop).toContain("Never reset a password or repeat an uncertain submission")
  expect(read("plugin/configure.md")).toContain("../desktop/SKILL.md#account-creation")
  expect(read("plugin/configure.md")).toContain("../secret/SKILL.md#hands-free-plugin-api-key")
  expect(secret).toContain("--key-site https://console.example.com")
  expect(secret).toContain("Only a `browser-approved` receipt")
  expect(secret).toContain("Suppress unfiltered stdout and stderr")
  expect(secret).toContain("ob-secret plugin-save SESSION REQUEST_ID")
  expect(secret).toContain("Do not repeat an uncertain creation or save")
  expect(secret).toContain("If a signed-in session is unavailable, use private entry instead")
  for (const text of [agents, desktop, secret]) {
    expect(text).toContain("ob-secret cancel REQUEST_ID")
    expect(text).toMatch(/verification during key retrieval/i)
  }
  expect(secret).toContain("Wait for the owner to opt in")
  expect(secret).toContain("without --key-site")
  expect(read("plugin/configure.md")).toContain("stop without VNC")
})

test("each dialog command in the ui skill has its tested starter in the desktop", () => {
  const skill = readFileSync(join(seedDir, "skills/ui/SKILL.md"), "utf8")
  const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8")
  const shipped = dockerfile
    .split("\n")
    .filter((line) => line.endsWith(" /opt/open-bot/seed/skills/ui/examples/"))
    .flatMap((line) => line.split(" ").slice(1, -1))
  const commands = Array.from(
    skill.matchAll(/^ob-ask ui --session SESSION --(json|react|html) (\S+)/gm),
  )
  expect(commands.map(([, engine]) => engine).sort()).toEqual(["html", "json", "react"])
  for (const [, , name] of commands) {
    const source = `examples/agent-dialogs/${name}`
    expect(shipped).toContain(source)
    expect(readFileSync(join(import.meta.dir, "../..", source)).length).toBeGreaterThan(0)
  }
})

test("Team mode advertises the team skill on boot and live switches only", () => {
  const home = mkdtempSync(join(tmpdir(), "ob-agent-mode-"))
  const dir = join(home, ".config/opencode")
  const path = join(dir, "AGENTS.md")
  const render = (...args: string[]) => {
    const proc = Bun.spawnSync(
      ["sh", join(seedDir, "apply-agents.sh"), ...args],
      { env: { ...process.env, HOME: home } },
    )
    expect(proc.exitCode, proc.stderr.toString()).toBe(0)
    return readFileSync(path, "utf8")
  }
  try {
    mkdirSync(dir, { recursive: true })
    const personal = render()
    expect(personal).not.toContain("- `team` —")
    expect(personal).toContain("- `council` —")
    expect(personal).toContain("- `viking` —")
    expect(personal).toContain("- `ui` —")
    expect(personal).toContain("- `ui-control` —")
    const team = render("team", "boot")
    expect(team).toContain("- `team` — Team mode is enabled. Load")
    expect(team).toContain("Team Packs")
    expect(team).toContain("- `ui` —")
    for (const installed of [personal, team]) {
      expectTypedCode(installed)
      expect(installed.match(/^- `passwords` — .*ob-password/gm)).toHaveLength(1)
    }
    appendFileSync(path, "\nExtra instructions\n")
    expect(render("personal")).toBe(personal + "\nExtra instructions\n")
    expect(render("team")).toBe(team + "\nExtra instructions\n")
    expect(render("team")).toBe(team + "\nExtra instructions\n")
    expect(render("personal", "boot")).toBe(personal)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// Permanent invariant: every agent on OpenBot must always understand the
// OpenBot ecosystem and how to discover, configure, and use installed plugins,
// and specialized personas (like Open-bot Plugin Creator) must never be
// overridden by the everyday personal-assistant framing. Do not delete or
// weaken these checks when editing AGENTS.md or opencode.json.
describe("OpenBot ecosystem & plugin knowledge enforcement (do not remove)", () => {
  test("AGENTS.md permanently teaches every agent how installed plugins and the OpenBot ecosystem work", () => {
    const start = agents.indexOf("## OpenBot Ecosystem & Plugins")
    expect(start).toBeGreaterThan(0)
    const section = agents.slice(start, agents.indexOf("<!-- skills:auto:start"))

    // Runtime & desktop ecosystem primitives
    expect(section).toContain("ob-memory")
    expect(section).toContain("ob-process")
    expect(section).toContain("--steps unlimited")
    expect(section).toContain("viking://~/skills/<name>/SKILL.md")

    // Discovering, inspecting, and configuring installed plugins
    expect(section).toContain("ob-plugin list")
    expect(section).toContain("ob-plugin guide <id>")
    expect(section).toContain("ob-plugin settings <id>")
    expect(section).toContain("ob-plugin vault <id>")

    // Where installed plugin capabilities live and how to use them
    expect(section).toContain("ob-plugin-<id>-*")
    expect(section).toContain("ob-skill get <name>")
    expect(section).toContain("opencode.mcp")
    expect(section).toContain("never restart the OpenCode daemon")
    expect(section).toContain("/apps")
    expect(section).toContain("synced database")
    expect(section).toContain("ob-plugin conflicts --all")
    expect(section).toContain("Extensions")

    // Keys and plugin secrets flow
    expect(section).toContain("ob-api-key <provider>")
    expect(section).toContain("plugin: true")
    expect(section).toContain("permissions.vaultCreate")
    expect(section).toContain("permissions.vaultRead")
    expect(section).toContain("plugin.store")

    // Marketplace & plugin creation boundaries
    expect(section).toContain("ob-plugin search")
    expect(section).toContain("ob-plugin info")
    expect(section).toContain("~/plugins-create/<slug>")
    expect(section).toContain("`plugin-creator`")
    expect(section).toContain("`plugin-privacy`")
    expect(section).toContain("`stress-test`")
    expect(section).toContain("`report`")
    expect(section).toContain("never as a substitute for an OpenBot plugin")
  })

  test("AGENTS.md and opencode.json enforce persona precedence over everyday-assistant defaults", () => {
    expect(agents).toContain("specialized persona is active")
    expect(agents).toContain("Open-bot Plugin Creator")
    expect(agents).toContain("take first priority over the everyday-assistant defaults")
    expect(opencode.agent.build.prompt).toContain("unless a specialized persona")
    expect(opencode.agent.build.prompt).toContain("Open-bot Plugin Creator")
  })

  test("skills index keeps plugin in Everyday & workspace and preserves plugin triggers", () => {
    const index = buildIndex()
    const everyday = index.slice(
      index.indexOf("### Everyday & workspace"),
      index.indexOf("### Team, admin & developer"),
    )
    expect(everyday).toContain("- `plugin` —")
    expect(everyday).toContain("Use when a task needs a capability")
    const plugin = everyday.split("\n").find(line => line.startsWith("- `plugin` —"))
    for (const term of ["chat renderers", "Mermaid", "OpenUI"])
      expect(plugin).toContain(term)
    expect(everyday).toContain("not for OpenBot plugins")
    expect(index).toContain("- `plugin-creator` —")
    expect(index).toContain("~/plugins-create/<slug>")
    expect(index).toContain("DIRECTIVE.md")
  })

  test("desktop instructions keep matching work here and reserve separate threads for user requests", () => {
    const thread = readFileSync(join(seedDir, "skills/thread/SKILL.md"), "utf8")
    const council = readFileSync(join(seedDir, "skills/council/SKILL.md"), "utf8")
    const persona = readFileSync(join(seedDir, "skills/persona/SKILL.md"), "utf8")
    for (const prompt of [agents, opencode.agent.build.prompt]) {
      expect(prompt).toContain(
        "Start a separate thread only when the user explicitly asks for one",
      )
    }
    expect(agents).toContain("If your current persona fits, do the work here")
    expect(agents).toContain("ob-persona list --verbose")
    expect(agents).toContain(
      "ob-thread start --council SLUG --persona ID --from SESSION",
    )
    expect(agents).toContain("exclude your active persona")
    expect(persona).toContain("Never delegate your task to your own persona ID")
    for (const skill of [thread, council]) {
      expect(skill.replace(/\s+/g, " ")).toContain(
        "Use `--standalone` only when the user explicitly asks for a separate thread",
      )
    }
    for (const prompt of [agents, thread, council, persona]) {
      expect(prompt).not.toContain("ob-thread start --standalone --persona")
      expect(prompt).not.toContain("/chat?thread=<id>")
    }
  })

  test("AGENTS.md and opencode.json enforce staying in the user's language without switching", () => {
    expect(agents).toContain("ALWAYS reply in the user's language")
    expect(agents).toContain("never switch to English or another language")
    expect(opencode.agent.build.prompt).toContain(
      "ALWAYS reply in the user's language and never switch languages later",
    )
  })
})
