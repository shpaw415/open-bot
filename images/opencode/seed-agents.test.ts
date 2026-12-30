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
import {
  desktopService,
  desktopServices,
} from "../../apps/control/src/nav/desktop-login-sites"
import { agentsPath, buildIndex, renderAgents } from "../../scripts/gen-agents"

const seedDir = join(import.meta.dir, "seed")
const agents = readFileSync(agentsPath, "utf8")
const opencode = JSON.parse(
  readFileSync(join(seedDir, "opencode.json"), "utf8"),
) as { agent: { build: { prompt: string } } }

test("every seed skill appears in the generated skills index", () => {
  const index = buildIndex()
  expect(index).toContain("`desktop` — Connect website accounts")
  expect(index).toContain("`improve` —")
  expect(index).not.toContain("undefined")
})

test("the committed skills index in seed AGENTS.md is fresh", () => {
  expect(renderAgents(agents)).toBe(agents)
})

test("website sign-in prompts direct the owner to the connection modal and reserve the vault for other sites", () => {
  const desktop = readFileSync(join(seedDir, "skills/desktop/SKILL.md"), "utf8")
  const secret = readFileSync(join(seedDir, "skills/secret/SKILL.md"), "utf8")
  for (const prompt of [agents, desktop, secret]) {
    expect(prompt).toContain("`ob-chrome --session SESSION login --list`")
    expect(prompt).toContain("`ob-chrome --session SESSION login SERVICE` once")
    expect(prompt).toContain("original foreground conversation")
    expect(prompt).toContain("login status OPERATION_ID")
    expect(prompt).toContain("Continue on [site]")
    expect(prompt).toMatch(
      /two (?:distinct )?confirmed rejections[^.]*in this request/,
    )
    for (const service of [
      "facebook",
      "amazon",
      "amazon-us",
      "amazon-ca",
      "google",
      "outlook",
      "outlook-work",
      "steam",
      "steam-community",
      "steam-support",
    ])
      expect(prompt).toContain(`\`${service}\``)
    expect(prompt).toContain("Never search for, navigate to or guess")
    expect(prompt).toContain("waiting=true")
    expect(prompt).toContain("Connect to [site]")
    expect(prompt).toContain("connection modal")
    expect(prompt).toContain("owner submits each step")
    expect(prompt).toContain("Never give browser instructions")
    expect(prompt).toContain("resumes the task automatically")
    expect(prompt).not.toContain("owner explicitly returns control")
    expect(prompt).not.toContain("desktop VNC only after")
    expect(prompt).toContain("regular Chrome")
    expect(prompt).toContain("Leave the account signed in")
    expect(prompt).toContain("login HTTPS_LOGIN_URL")
    expect(prompt).not.toContain("use the vault by default")
  }
  expect(desktop).toContain("self-hosted")
  expect(desktop).toContain("API or Git credentials")
  expect(desktop).toContain("correct the first confirmed rejection in place")
  expect(desktop).toContain(
    "**Continue on [site]** only after two confirmed rejections",
  )
  expect(desktop).toContain("separately approved OAuth integration")
  expect(desktop).toContain("login status OPERATION_ID")
  expect(desktop).toContain("vault REQUEST read")
})

test("the desktop skill pairs each connection card name with its actual CLI service", () => {
  const desktop = readFileSync(join(seedDir, "skills/desktop/SKILL.md"), "utf8")
  const table = desktop
    .split("### Built-in website connections")[1]!
    .split("###")[0]!
  const rows = Array.from(
    table.matchAll(/^\| ([^|\n]+) \| `([a-z0-9-]+)` \|$/gm),
    ([, name, id]) => [id, name],
  )
  expect(rows.sort()).toEqual(
    desktopServices.map(({ id, name }) => [id, name]).sort(),
  )
  expect(desktop).toContain("Connect to Steam Community")
  expect(desktop).toContain("Se connecter à Steam Community")
  expect(desktop).toContain("Steam Guard")
  expect(desktop).toContain("Resume sign-in")
  expect(desktop).toContain("Only **Use this account** confirms the choice")
  expect(desktop).toContain("**Review account** opens the same preview")
})

test("AI website instructions distinguish chat, console and provider configuration", () => {
  const skill = (name: string) =>
    readFileSync(join(seedDir, "skills", name, "SKILL.md"), "utf8")
  const desktop = skill("desktop")
  for (const prompt of [agents, desktop, skill("secret"), skill("providers")]) {
    for (const id of ["openai", "anthropic", "zai"]) {
      expect(prompt).toContain(`\`${id}\``)
    }
    expect(prompt).toContain("API keys")
  }
  for (const [alias, id] of [
    ["chatgpt", "openai"],
    ["claude", "anthropic"],
    ["antropic", "anthropic"],
    ["z.ai", "zai"],
  ] as const) {
    expect(desktop).toContain(`\`${alias}\``)
    expect(desktopService(alias)?.id).toBe(id)
  }
  expect(desktop).toContain("Gemini and Google AI Studio use `google`")
  expect(desktop).toContain("GitHub Copilot use `github`")
  expect(desktop).toContain("Never approve third-party OAuth")
  expect(desktop).toContain("Stop on password-only or unsupported steps")
  expect(desktop).toContain("never unlock VNC")
  expect(desktop).toContain("Never read the owner's inbox")
  for (const prompt of [agents, desktop, skill("providers")]) {
    expect(prompt).toContain("`openai-platform`")
    expect(prompt).toContain("`claude-console`")
    expect(prompt).toContain("subscriptions")
  }
})

test("related skills keep sign-in out of app automation, generated dialogs and background work", () => {
  const skill = (name: string) =>
    readFileSync(join(seedDir, "skills", name, "SKILL.md"), "utf8")
  expect(agents).toContain("## Website connections")
  expect(agents).toContain("Never hand over the screen for login")
  for (const name of ["apps", "providers", "research", "ui", "ui-control"]) {
    expect(skill(name)).toContain("website sign-in")
    expect(skill(name)).toContain("`desktop`")
  }
  expect(skill("apps")).toContain("Never launch a native app")
  expect(skill("research")).toContain("public pages only")
  expect(skill("ui")).toContain("Never recreate it")
  expect(skill("ui-control")).toContain("Never use `ob-ui` to inspect")
  expect(skill("cron")).toContain("Never run `ob-chrome login`")
  for (const name of ["council", "thread"]) {
    expect(skill(name)).toContain("original foreground conversation")
    expect(skill(name)).toContain("coordinator")
  }
})

test("plugin setup goes straight to configuration and creation ends with an offer", () => {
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
  for (const text of [agents, read("plugin-creator/SKILL.md")]) {
    expect(text).toContain("I can help configure it too. Just ask.")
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
  expect(secret).toContain("temporary vault Chrome, use private entry instead")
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
