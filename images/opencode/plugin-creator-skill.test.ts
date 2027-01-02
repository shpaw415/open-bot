import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { isAgentUI } from "../../packages/agent-ui"

const skillDir = join(import.meta.dir, "seed/skills/plugin-creator")
const index = readFileSync(join(skillDir, "SKILL.md"), "utf8")
const CARDS = [
  "ai-connectors.md",
  "dashboard-actions.md",
  "projects.md",
  "embedded-dashboards.md",
  "directive.md",
  "shape.md",
  "manifest.md",
  "tools-cron.md",
  "server.md",
  "pages-theme.md",
  "media-capture.md",
  "panels.md",
  "desktop-mode.md",
  "apps-handoff.md",
  "payloads.md",
  "testing.md",
  "review.md",
  "cleanup.md",
  "publish.md",
]

const REFERENCE_DOCS = [
  "reference/manifest-advanced.md",
  "reference/shell-surfaces.md",
  "reference/databases-sync.md",
  "reference/server-testing-api.md",
]

describe("plugin-creator seed skill", () => {
  test("clear builds start directly, opt-in choices and existing plans keep their gates", () => {
    const read = (file: string) => readFileSync(join(skillDir, file), "utf8")
    const plan = read("directive.md")
    const review = read("review.md")
    const choice = plan.indexOf("ob-ask choice --session SESSION")
    const start = plan.indexOf("ob-ask plugin-plan --session SESSION")
    expect(choice).toBeGreaterThan(0)
    expect(start).toBeGreaterThan(choice)
    expect(plan.indexOf("Right after scaffolding")).toBeGreaterThan(start)
    for (const guide of [index, plan]) {
      expect(guide).toContain("summarize the plan and proceed without effort or start cards")
      expect(guide).toContain("a plan card is already in use")
      expect(guide).not.toContain("every new build, even a fully specified one")
    }
    expect(plan).toContain("plan alone, answer and stop before scaffolding")
    expect(plan).toContain("Only when the user wants to choose the effort")
    expect(plan).toContain("cards opened before an upgrade")
    expect(plan).toContain("Never switch a paused or rejected plan")
    expect(plan).toContain("use more AI tokens")
    expect(plan).toContain("Start development")
    expect(plan).toContain("present the revised plan")
    expect(plan).toContain("Wait for an explicit start")
    for (const [level, target] of [
      ["Minimal", "7"],
      ["Medium", "8.5"],
      ["High", "10"],
    ]) {
      expect(plan).toContain(`--option "${level} · ${target}/10`)
      expect(review).toContain(`\`${level!.toLowerCase()}\` | ${target}/10`)
    }
    for (const guide of [index, review, read("../stress-test/SKILL.md")])
      expect(guide).toContain(
        "ob-plugin council start DIR --from SESSION --effort LEVEL",
      )
    expect(review).toContain("Never average")
    expect(review).toContain("required fix prevents approval")
    expect(review).toContain("why: regression:")
    expect(review).toContain("why: missed:")
    expect(review).toContain("six correction rounds per request")
    expect(review).toContain("Never request another cycle")
    expect(review).toContain("--new-request")
    for (const guide of [index, review]) {
      expect(guide).toContain("ob-plugin council continue DIR --from SESSION")
      expect(guide).toContain("--until-done")
    }
    expect(review).toContain("continue puis installe")
    expect(review).toContain("fresh, explicit user instruction")
    expect(review).toContain("Never issue `council continue` on a wake")
    expect(review).toContain("even at a correction pause")
    expect(review).toContain("Two consecutive stalls still pause work")
    for (const file of ["testing.md", "../plugin/configure.md", "../stress-test/SKILL.md"])
      expect(read(file)).toContain("review.md#continue-a-paused-review")
    expect(index).toContain("Stop on pause")
    expect(read("testing.md")).toContain("before batching corrections")
    expect(read("../stress-test/SKILL.md")).toContain("share the original correction budget")
    for (const guide of [read("shape.md"), read("manifest.md"), review]) {
      expect(guide).toContain("opencode.agentsMd")
      expect(guide).toContain("persona")
      expect(guide).toContain("global")
    }
    for (const guide of [
      read("manifest.md"),
      read("publish.md"),
      read("tools-cron.md"),
      review,
    ])
      expect(guide).toContain("optionalDependencies")
    expect(read("tools-cron.md")).not.toContain(
      "Companion plugins are optional",
    )
    expect(read("publish.md")).toContain("review.versions")
    expect(read("publish.md")).toContain("ob-plugin info ID")
  })

  test("the conversation comes first and setup and release stay separate", () => {
    const read = (file: string) => readFileSync(join(skillDir, file), "utf8")
    const directive = read("directive.md")
    expect(index.indexOf("ob-ask plugin-plan")).toBeGreaterThan(0)
    expect(index.indexOf("ob-ask plugin-plan")).toBeLessThan(index.indexOf("## What a plugin"))
    expect(index).not.toContain("## Workflow cards")
    for (const guide of [index, directive, read("../worker/create.md"), read("review.md")]) {
      expect(guide).toContain("explicit effort in the current request")
      expect(guide).toContain("Default to medium")
    }
    expect(directive).toContain("--recommended 2")
    expect(directive).toContain("ob-ask ui --session SESSION --json FILE")
    const form = JSON.parse(directive.split("```json\n")[1]!.split("```")[0]!)
    expect(form.components).toHaveLength(2)
    expect(isAgentUI({
      engine: "json", size: "medium", displayOnly: false, components: form.components,
    })).toBe(true)
    expect(directive).toContain("2,000 characters")
    expect(directive).toContain("**Pause**")
    expect(directive).toContain("**Request changes**")
    expect(read("publish.md")).toContain("Only publish when requested")
    expect(index).toContain("one safe first action")
    expect(index).toContain("(/stock-tracker:inventory)")
    for (const file of ["testing.md", "../preview/SKILL.md", "../plugin/reference/dashboard-pages.md"])
      expect(read(file)).not.toContain("--entry ~/plugins-create")
    expect(read("testing.md")).toContain("capture --content /home/agent/workspace/")
    expect(read("testing.md")).toContain("Exercise a real interaction")
  })

  test("creators and Good practices reviewers consider scoped, consented context sharing", () => {
    const read = (file: string) => readFileSync(join(skillDir, file), "utf8")
    const practices = read("review.md").split("### 2. Good practices")[1]!.split("### 3.")[0]!
    for (const guide of [index, read("shape.md"), practices, read("testing.md")]) {
      expect(guide).toContain("../intent/SKILL.md")
    }
    expect(practices).toContain("broken requested handoff")
    expect(practices).toContain("Leave unrelated capabilities out of the score")
    const intents = read("../intent/SKILL.md")
    for (const topic of ["low-stock.ts", "apps.listIntents", "apps.request", "apps.handle",
      "Declining the return", "../plugin/configure.md"]) {
      expect(intents).toContain(topic)
    }
    expect(read("testing.md")).toContain("two visible apps")
  })

  test("the index is loadable and points at every card", () => {
    expect(index).toContain("name: plugin-creator")
    for (const card of [...CARDS, ...REFERENCE_DOCS]) {
      expect(index).toContain(card)
      expect(existsSync(join(skillDir, card))).toBe(true)
    }
  })

  test("Cleanup follows review and testing before local handoff or release", () => {
    const read = (file: string) => readFileSync(join(skillDir, file), "utf8")
    const steps = Array.from(index.matchAll(/^\d+\. \*\*([^*]+)\*\*/gm), match => match[1]?.replace(/\.$/, ""))
    expect(steps.slice(-5)).toEqual([
      "Review before execution",
      "Test & stress-test",
      "Cleanup",
      "Deliver privately by default",
      "Publish only when requested",
    ])
    for (const file of ["testing.md", "../stress-test/SKILL.md", "publish.md"]) {
      expect(read(file)).toContain("cleanup.md")
    }
    const cleanup = read("cleanup.md")
    expect(cleanup).toContain("mock data")
    expect(cleanup).toContain("isolated test fixtures")
    expect(cleanup).toContain("Never reset storage")
    expect(cleanup).toContain("fresh approval")
    expect(cleanup).toContain("ob-plugin council check DIR")
  })

  test("creators check Open-bot AI for task fit before proposing a third party", () => {
    expect(index).toMatch(/ai-connectors\.md.*Open-bot AI first.*third-party model/)
    const guide = readFileSync(join(skillDir, "ai-connectors.md"), "utf8")
    expect(guide).toContain("ob-thread models")
    expect(guide).toContain("Only if none fits or the provider is unavailable")
    expect(guide).toContain("Manage access")
    expect(guide).toContain("Never retry on a different model")
  })

  test("the AI example prefers compatible grants and only calls the saved model", async () => {
    const guide = readFileSync(join(skillDir, "ai-connectors.md"), "utf8")
    const example = guide.match(/```ts\r?\n([\s\S]*?)\r?\n```/)?.[1]
    if (!example) throw Error("Missing AI owner route example")
    const route = new Function("ctx", `return (async () => {\n${example}\n})()`)
    const calls: string[] = []
    const run = (models: object[] | Error, model = "", failChat = false): Promise<Response> => route({
      config: { read: () => ({ settings: { model } }) },
      ai: {
        models: async () => {
          if (models instanceof Error) throw models
          return models
        },
        chat: async (input: { model: string }) => {
          calls.push(input.model)
          if (failChat) throw Error("Provider unavailable")
          return { choices: [{ message: { content: "summary" } }] }
        },
      },
    })
    const other = { id: "vendor/team/model", kind: "chat", execution: "inference" }
    const managed = { ...other, id: "open-bot-ai/obai-example" }
    const grants = [other, managed]
    expect(await (await run(grants)).json()).toEqual({ choices: [managed.id] })
    const fallback = [
      other,
      { ...managed, execution: "desktop" },
      { ...managed, kind: "embedding" },
    ]
    expect(await (await run(fallback)).json()).toEqual({ choices: [other.id] })
    expect(await (await run([])).json()).toEqual({ choices: [] })
    const denied = await run(Error("No active grant"))
    expect(denied.ok).toBe(false)
    expect((await denied.json()).error).toContain("Manage access")
    expect((await run([other], managed.id)).status).toBe(403)
    expect(calls).toEqual([])
    await run(grants, managed.id)
    await run(grants, other.id)
    expect((await run(grants, managed.id, true)).ok).toBe(false)
    expect(calls).toEqual([managed.id, other.id, managed.id])
  })

  test("agents find media capture from the app and testing guides", () => {
    for (const file of ["pages-theme.md", "testing.md"]) {
      expect(readFileSync(join(skillDir, file), "utf8")).toContain("media-capture.md")
    }
  })

  test("agents discover Desktop Mode from the catalog and related workflows", () => {
    const read = (file: string) => readFileSync(join(skillDir, file), "utf8")
    const agents = read("../../AGENTS.md")
    expect(agents).toMatch(/- `plugin-creator` — .*Desktop Mode/)
    expect(agents).toContain("plugin-creator/desktop-mode.md")
    for (const file of ["pages-theme.md", "panels.md", "apps-handoff.md", "testing.md",
      "../plugin/SKILL.md", "../stress-test/SKILL.md"]) {
      expect(read(file)).toContain("desktop-mode.md")
    }
    expect(read("../intent/SKILL.md")).toContain("visible Desktop Mode windows")
    expect(read("../ui-control/SKILL.md")).toContain("/desk")
  })

  test("the persona instruction names this skill", () => {
    const personas = readFileSync(
      join(import.meta.dir, "../../apps/control/src/personas.ts"),
      "utf8",
    )
    expect(personas).toContain('"plugin-creator"')
    expect(personas).toContain("plugin-creator skill's guide")
  })

  test("the studio walkthrough gets preview URLs from the registered job and waits for the stage", () => {
    const guide = (file: string) => readFileSync(join(skillDir, file), "utf8")
      .split("## Test a theme before installation")[1]?.split("\n## ")[0]?.trim()
    const preview = guide("testing.md")
    expect(preview).toEqual(guide("../../../../../docs/plugin-appearance.md"))
    expect(preview).toContain("ob-plugin dev DIR --theme")
    expect(preview).toContain('ob-process log "$id"')
    expect(preview).toContain('.mode == "theme"')
    expect(preview).toContain('ob-process stop "$id"')
    expect(preview).toContain("data-forced-colors=false")
    expect(preview).toContain("data-overflow=false")
  })

  test("the cards carry the load-bearing conventions", () => {
    const read = (card: string) => readFileSync(join(skillDir, card), "utf8")
    // smallest-shape ladder and runtime token rules
    expect(read("shape.md")).toContain("smallest plugin")
    expect(read("shape.md")).toContain("[cron-agent]")
    // loops and checks run inside scripts, never as repeated agent steps
    expect(read("shape.md")).toContain("Loops live in scripts")
    expect(read("tools-cron.md")).toContain("script over prompt")
    expect(read("tools-cron.md")).toContain("silent-guard pattern")
    expect(read("testing.md")).toContain("silence test")
    // test ladder follows the shipped smoke.test.ts convention
    expect(read("testing.md")).toContain("smoke.test.ts")
    expect(read("testing.md")).toContain("bun test")
    expect(read("testing.md")).toContain("fresh temp directory")
    // Host tokens with system fallbacks, theme preview and guarded frame APIs
    expect(read("pages-theme.md")).toContain("var(--ob-surface, Canvas)")
    expect(read("pages-theme.md")).toContain("color-scheme: light dark")
    expect(read("pages-theme.md")).toContain("openbot.theme.onChange(listener)")
    expect(read("pages-theme.md")).toContain("testing.md#test-a-theme-before-installation")
    expect(read("testing.md")).toContain('mode: "theme"')
    expect(read("pages-theme.md")).toContain("x-open-bot-page-token")
    // review council: security, good practices, conditional UI/UX before using or publishing
    const review = read("review.md")
    expect(review).toContain("before installing it onto the desktop for use")
    expect(review).toContain('--role "Security"')
    expect(review).toContain('--role "Good practices"')
    expect(review).toContain('--role "UI/UX"')
    expect(review).toContain("Whenever the plugin has a dashboard")
    expect(review).toContain("read-only")
    expect(review).toContain("Score: 8.5/10")
    expect(review).toContain("Change:")
    expect(review).toContain("Required:")
    expect(review).not.toContain('"verdict"')
    expect(review).toContain("Self-review never substitutes for the council")
    expect(review).toContain("never retry or evade a watchdog stop")
    expect(review).toContain("ob-thread council close")
    expect(review).toContain(
      "![council: <review-name>](open-bot://council/<review-name>)",
    )
    expect(read("testing.md")).toContain("review.md")
    expect(read("publish.md")).toContain("review.md")
    // audience adaptation, clarification, and DIRECTIVE.md blueprint
    const directive = read("directive.md")
    expect(directive).toContain("non-technical")
    expect(directive).toContain("viking://~/memories/preferences/open-bot-setup.md")
    expect(directive).toContain("openviking_find")
    expect(directive).toContain("DIRECTIVE.md")
    expect(directive).toContain("Do NOT add `DIRECTIVE.md` to `files[]`")
    expect(directive).toContain("ob-ask")
    // live landing, request-loop, navigation, and responsiveness verification + Bun production mode
    expect(read("pages-theme.md")).toContain("development: false")
    expect(read("pages-theme.md")).toContain("Avoid request and reload loops")
    expect(read("pages-theme.md")).toContain("In-dashboard navigation")
    expect(read("pages-theme.md")).toContain("scrollWidth")
    expect(read("testing.md")).toContain("ob-plugin dev")
    expect(read("testing.md")).toContain("stageUrl")
    expect(read("testing.md")).toContain("diagnosticsUrl")
    expect(read("testing.md")).toContain("controlUrl")
    expect(read("testing.md")).toContain("probeUrl")
    expect(read("testing.md")).toContain("ob-page --session SESSION read --frame")
    expect(read("testing.md")).toContain("ob-chrome --session SESSION network --frame")
    expect(read("testing.md")).toContain(
      "ob-chrome --session SESSION console --frame --level error",
    )
    expect(read("testing.md")).toContain("request-loop")
    expect(read("testing.md")).toContain("/_bun/hmr")
    expect(read("testing.md")).toContain("In-dashboard navigation")
    expect(read("testing.md")).toContain("scrollWidth")
    expect(read("testing.md")).toContain("viewport mobile")
    // Guided tour enforcement for kind:app tabs
    expect(directive).toContain("Guided Tour Plan (REQUIRED")
    expect(read("pages-theme.md")).toContain("Guided tour (enforced")
    expect(read("pages-theme.md")).toContain("dashboard.tours")
    expect(read("pages-theme.md")).toContain("openbot?.tours?.offer")
    // #406: a plugin tour is checked with --plugin DIR; a bare validate is the personal check.
    expect(read("testing.md")).toContain("ob-tour validate FILE --plugin DIR")
    expect(read("testing.md")).not.toContain(
      "**do not** run `ob-tour validate`",
    )
    expect(read("testing.md")).toContain("there is no `slug` field")
    expect(read("testing.md")).toContain('mode: "none"')
    expect(directive).toContain("there is no `slug` field")
    expect(read("testing.md")).toContain("Gate D — Guided tour")
    expect(review).toContain("Guided tour (enforced")
    // Directive reviewer role in review.md
    expect(review).toContain('--role "Directive"')
    expect(review).toContain("DIRECTIVE.md")
    expect(review).toContain("In-dashboard navigation")
    // Cross-plugin app handoff, "Open with...", and inline iframe embedding card
    const handoff = read("apps-handoff.md")
    expect(handoff).toContain("openbot.apps.list")
    expect(handoff).toContain("openbot.apps.open")
    expect(handoff).toContain("openbot.apps.render")
    expect(handoff).toContain("openbot.apps.onOpen")
    expect(handoff).toContain("already_open")
    expect(handoff).toContain("openbot.context.embedded")
    expect(handoff).toContain("dashboard.tabs[].extensions")
    expect(handoff).toContain("filepath:")
    expect(handoff).toContain("the file does not exists")
    expect(handoff).toContain("file_not_found")
    // narrow schema reads instead of whole-file dumps
    expect(index).toContain("jq '.properties.dashboard'")
  })

  test("embedded dashboards & composable modals card and shipped example stay in sync (API 1.9.0)", () => {
    const read = (file: string) => readFileSync(join(skillDir, file), "utf8")
    const card = read("embedded-dashboards.md")
    for (const needle of [
      "API 1.9.0",
      "dashboard.modals[].tab",
      "apps.open.modal",
      'target: "modal"',
      "openbot.context.surface",
      "openbot.context.embedSlot",
      "<open-bot-dashboard",
      "OpenBotDashboardTagProps",
      "modal-embed",
      "```plugin-dashboard",
      "examples/embedded-dashboards/open-bot.plugin.json",
    ]) {
      expect(card).toContain(needle)
    }
    expect(read("apps-handoff.md")).toContain("embedded-dashboards.md")
    expect(read("reference/shell-surfaces.md")).toContain("embedded-dashboards.md")
    const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8")
    const shipped = [
      "examples/embedded-dashboards/open-bot.plugin.json",
      "examples/embedded-dashboards/main.tsx",
      "examples/embedded-dashboards/index.html",
      "examples/embedded-dashboards/server.ts",
    ]
    const copyLine = dockerfile
      .split("\n")
      .find((line) =>
        line.endsWith(" /opt/open-bot/seed/skills/plugin-creator/examples/embedded-dashboards/"),
      )
    expect(copyLine).toBeDefined()
    for (const rel of shipped) {
      expect(copyLine).toContain(rel)
      expect(existsSync(join(import.meta.dir, "../..", rel))).toBe(true)
    }
  })
})
