import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const skillDir = join(import.meta.dir, "seed/skills/plugin-creator")
const index = readFileSync(join(skillDir, "SKILL.md"), "utf8")
const CARDS = [
  "shape.md",
  "manifest.md",
  "tools-cron.md",
  "pages-theme.md",
  "panels.md",
  "payloads.md",
  "testing.md",
  "review.md",
  "publish.md",
]

describe("plugin-creator seed skill", () => {
  test("the index is loadable and points at every card", () => {
    expect(index).toContain("name: plugin-creator")
    for (const card of CARDS) {
      expect(index).toContain(card)
      expect(existsSync(join(skillDir, card))).toBe(true)
    }
  })

  test("the persona instruction names this skill", () => {
    const personas = readFileSync(
      join(import.meta.dir, "../../apps/control/src/personas.ts"),
      "utf8",
    )
    expect(personas).toContain('"plugin-creator"')
    expect(personas).toContain("plugin-creator skill's guide")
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
    // theme: variables + dark override + guarded frame APIs
    expect(read("pages-theme.md")).toContain("--surface")
    expect(read("pages-theme.md")).toContain("prefers-color-scheme: dark")
    expect(read("pages-theme.md")).toContain("x-open-bot-page-token")
    // review council: security, good practices, conditional UI/UX before using or publishing
    const review = read("review.md")
    expect(review).toContain("before installing it onto the desktop for use")
    expect(review).toContain('--role "Security"')
    expect(review).toContain('--role "Good practices"')
    expect(review).toContain('--role "UI/UX"')
    expect(review).toContain("Whenever the plugin has a dashboard")
    expect(review).toContain("read-only")
    expect(review).toContain('"verdict":"approve"')
    expect(review).toContain('"verdict":"changes-requested"')
    expect(review).toContain("Self-review never substitutes for the council")
    expect(review).toContain("never retry or evade a watchdog stop")
    expect(review).toContain("ob-thread council close")
    expect(review).toContain(
      "![council: <review-name>](open-bot://council/<review-name>)",
    )
    expect(read("testing.md")).toContain("review.md")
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
    expect(read("publish.md")).toContain("review.md")
    // narrow schema reads instead of whole-file dumps
    expect(index).toContain("jq '.properties.dashboard'")
  })
})
