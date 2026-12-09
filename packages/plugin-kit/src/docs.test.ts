// Docs-drift harness (Plugin Workflow Council DOC1/DOC2/DOC4): platform
// truth lives in plugin-kit — every prose surface that repeats it must stay
// in sync or this file fails. Covers:
//  1. Every fenced jsonc manifest in the root README validates (the first
//     thing a human copies must be tested like code).
//  2. The ob-plugin.sh scaffold/quick-reference teaches the review windows,
//     the tab kinds, the typed configs, and the cron run modes the
//     validator actually enforces.
//  3. The docs site teaches the lazy page-server lifecycle and the real
//     port range (4740-4759), never the pre-lazy wording — and, with the
//     skills and the CLI, the always-on lifecycle and the cold-start budget
//     the validator enforces.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  PAGE_START_TIMEOUT_DEFAULT_SECONDS,
  PAGE_START_TIMEOUT_MAX_SECONDS,
  PAGE_START_TIMEOUT_MIN_SECONDS,
  REVIEW_MANIFEST_CHARS,
  REVIEW_PAYLOAD_FILE_CHARS,
  REVIEW_PAYLOAD_TOTAL_CHARS,
  REVIEW_TAR_PATH_MAX,
  UI_BUNDLE_MAX_BYTES,
  validatePluginManifest,
} from "./manifest"

const repoRoot = join(import.meta.dir, "../../..")
const seedSkill = (path: string) =>
  join(repoRoot, "images/opencode/seed/skills", path)
// Prose writes the windows the way a person reads them ("1,000,000 chars").
const readable = (value: number) => value.toLocaleString("en-US")

function fencedJsoncBlocks(text: string): string[] {
  const blocks: string[] = []
  const pattern = /```jsonc\n([\s\S]*?)```/g
  for (const match of text.matchAll(pattern)) {
    blocks.push(match[1] ?? "")
  }
  return blocks
}

// jsonc: strip // comments, then tighten it into strict JSON.
function parseJsonc(text: string): unknown {
  const stripped = text
    .split("\n")
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
    .join("\n")
  return JSON.parse(stripped)
}

describe("docs drift", () => {
  test("every fenced manifest in the root README validates", () => {
    const readme = readFileSync(join(repoRoot, "README.md"), "utf8")
    const manifests = fencedJsoncBlocks(readme).filter(
      (block) => block.includes('"id"') && block.includes('"repo"'),
    )
    expect(manifests.length).toBeGreaterThan(0)
    for (const block of manifests) {
      const parsed = parseJsonc(block)
      const result = validatePluginManifest(parsed)
      expect(
        result.ok
          ? true
          : result.issues.map((issue) => `${issue.path}: ${issue.message}`),
      ).toBe(true)
    }
  })

  test("ob-plugin.sh teaches the review windows and validator shapes", () => {
    const cli = readFileSync(join(repoRoot, "scripts/ob-plugin.sh"), "utf8")
    // Review windows mirror the constants (the CLI hardcodes them for
    // pre-flight checks; keep the two surfaces in sync).
    expect(cli).toContain(
      `REVIEW_PAYLOAD_FILE_CHARS=${REVIEW_PAYLOAD_FILE_CHARS}`,
    )
    expect(cli).toContain(
      `REVIEW_PAYLOAD_TOTAL_CHARS=${REVIEW_PAYLOAD_TOTAL_CHARS}`,
    )
    expect(cli).toContain(`REVIEW_MANIFEST_CHARS=${REVIEW_MANIFEST_CHARS}`)
    expect(cli).toContain(`REVIEW_TAR_PATH_MAX=${REVIEW_TAR_PATH_MAX}`)
    // The scaffold quick-reference documents the shapes the validator
    // enforces — the stale lines that inspired this harness must not return.
    expect(cli).toContain("kind: app|page|iframe")
    expect(cli).toContain("run?: prompt|script|both|auto")
    expect(cli).toContain("type?: string|bool|number|enum")
    expect(cli).toContain("hooks[]: {event: session.idle|thread.created")
  })

  // #294: the per-file and total review windows were documented nowhere —
  // only the 8 MB bundle cap was — so a cohort inlined a vendor bundle and
  // learned the windows from a warning after the fact. Every surface that
  // states the cap must state the windows beside it, from the constants.
  test("the review windows are stated beside the bundle cap, everywhere the cap is", () => {
    const cli = readFileSync(join(repoRoot, "scripts/ob-plugin.sh"), "utf8")
    expect(cli).toContain(`UI_BUNDLE_CAP_BYTES=${UI_BUNDLE_MAX_BYTES}`)
    // The installer enforces that cap at build time; the CLI mirror and the
    // constant must not drift from it.
    const artifact = readFileSync(
      join(repoRoot, "apps/control/src/plugin-artifact.ts"),
      "utf8",
    )
    expect(artifact).toContain(
      `${UI_BUNDLE_MAX_BYTES / (1024 * 1024)} * 1024 * 1024`,
    )
    // The scaffold README and `ob-plugin new` interpolate the same constants,
    // so the numbers a new plugin sees cannot go stale.
    expect(cli).toContain(
      "security review reads at most $REVIEW_PAYLOAD_FILE_CHARS chars of any one file and $REVIEW_PAYLOAD_TOTAL_CHARS chars",
    )
    expect(cli).toContain("under $UI_BUNDLE_CAP_BYTES bytes at install")
    expect(cli).toContain(
      "size budget: files[] payloads are security-reviewed up to $REVIEW_PAYLOAD_FILE_CHARS chars per file",
    )
    // The windows, in every card that states a payload or page budget.
    const windows = [
      "plugin/SKILL.md",
      "plugin-creator/shape.md",
      "plugin-creator/pages-theme.md",
      "plugin-creator/payloads.md",
      "plugin-creator/manifest.md",
    ]
    for (const doc of windows) {
      const text = readFileSync(seedSkill(doc), "utf8")
      expect(text, doc).toContain(readable(REVIEW_PAYLOAD_FILE_CHARS))
      expect(text, doc).toContain(readable(REVIEW_PAYLOAD_TOTAL_CHARS))
    }
    // The bundle cap, in every card that states it — the windows must stand
    // right beside it, never the cap alone.
    for (const doc of [
      "plugin/SKILL.md",
      "plugin-creator/pages-theme.md",
      "plugin-creator/payloads.md",
    ]) {
      expect(readFileSync(seedSkill(doc), "utf8"), doc).toContain(
        readable(UI_BUNDLE_MAX_BYTES),
      )
    }
    // The headroom advisory is the CLI's constant; the card that explains it
    // must quote the same percentage.
    const headroom = cli.match(/^REVIEW_HEADROOM_PERCENT=(\d+)$/m)?.[1]
    expect(headroom).toBeDefined()
    expect(
      readFileSync(seedSkill("plugin-creator/payloads.md"), "utf8"),
    ).toContain(`${headroom}% of a window is a warning`)
  })

  // #297: validate's verdict is its last line only. Every surface that tells
  // the agent how to read validate must name the outcomes.
  test("the skills teach validate's single outcome line", () => {
    const cli = readFileSync(join(repoRoot, "scripts/ob-plugin.sh"), "utf8")
    expect(cli).toContain('outcome="valid with warnings"')
    expect(cli).toContain('outcome="rejected for publish: $reason"')
    expect(cli).toContain('outcome="unverified: $reason"')
    for (const doc of [
      "plugin/SKILL.md",
      "plugin-creator/pages-theme.md",
      "plugin-creator/testing.md",
      "plugin-creator/publish.md",
    ]) {
      const text = readFileSync(seedSkill(doc), "utf8")
      expect(text, doc).toContain("rejected for publish")
      expect(text, doc).toContain("unverified")
      expect(text, doc).toContain("valid with warnings")
    }
    // The lazy-payload card is reachable from the index.
    expect(
      readFileSync(seedSkill("plugin-creator/SKILL.md"), "utf8"),
    ).toContain("payloads.md")
    expect(readFileSync(seedSkill("plugin/SKILL.md"), "utf8")).toContain(
      "payloads.md",
    )
  })

  test("the docs site teaches the lazy page-server lifecycle and real ports", () => {
    const mdx = readFileSync(
      join(repoRoot, "apps/doc/src/pages/docs/plugins.mdx"),
      "utf8",
    )
    expect(mdx).toContain("4740–4759")
    expect(mdx).not.toContain("4740-4719")
    expect(mdx).toContain("Fully lazy")
    expect(mdx).not.toContain("run by the control plane at install")
  })

  // The page-server lifecycle knobs are only useful when an author can find
  // them: every surface that documents the manifest states both, with the
  // budget's window from the constants.
  test("every authoring surface teaches alwaysOn and the cold-start budget", () => {
    const cli = readFileSync(join(repoRoot, "scripts/ob-plugin.sh"), "utf8")
    expect(cli).toContain("alwaysOn?, startTimeoutSeconds?")
    const mdx = readFileSync(
      join(repoRoot, "apps/doc/src/pages/docs/plugins.mdx"),
      "utf8",
    ).replace(/\u2013/g, "-")
    expect(mdx).toContain("`dashboard.pages.alwaysOn`")
    expect(mdx).toContain("`dashboard.pages.startTimeoutSeconds`")
    expect(mdx).toContain(
      `Default ${PAGE_START_TIMEOUT_DEFAULT_SECONDS}, ${PAGE_START_TIMEOUT_MIN_SECONDS}-${PAGE_START_TIMEOUT_MAX_SECONDS}`,
    )
    expect(mdx).toContain("plugin_page_starting")
    expect(mdx).toContain("plugin_page_backoff")
    // The two creator cards that decide the shape and fill the manifest
    // name the always-on option, so an author meets it before the page.
    for (const doc of [
      "plugin-creator/shape.md",
      "plugin-creator/manifest.md",
    ]) {
      const text = readFileSync(seedSkill(doc), "utf8")
      expect(text, doc).toContain("alwaysOn")
      expect(text, doc).toMatch(
        /never wakes a sleeping desktop|five idle minutes/,
      )
    }
    for (const doc of ["plugin/SKILL.md", "plugin-creator/pages-theme.md"]) {
      const text = readFileSync(seedSkill(doc), "utf8")
      expect(text, doc).toContain("alwaysOn")
      expect(text, doc).toContain("startTimeoutSeconds")
      // The readiness contract: a 503 from /healthz keeps the start waiting.
      expect(text, doc).toMatch(/healthz[^\n]*503/)
      // And the boundary of "always on": never a wake, never a keep-awake.
      expect(text, doc).toMatch(/never wakes a sleeping desktop/)
    }
  })
})
