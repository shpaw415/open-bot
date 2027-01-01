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
//  4. (2026-12-09 truth pass) The facts the plugin skills and docs state
//     about the product's own behaviour are read back from the code that
//     implements them: the install policy, the guard cron's lifetime, where
//     a dashboard lives, what a cron script may assume, the MCP PATH, what
//     doctor runs, what a plain publish does, and the reference plugin's
//     guard. Each of these was wrong in prose while the code had moved.
import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  PLUGIN_DB_CHANGE_ROWS_MAX,
  PLUGIN_DB_ROWS_MAX,
  PLUGIN_DB_SIZE_MAX_MB,
  PLUGIN_DB_STMTS_MAX,
  PLUGIN_DB_TIMEOUT_MS,
} from "./database"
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
import { VENDORED_MIN_AGE_DAYS } from "./vendored-npm"

const repoRoot = join(import.meta.dir, "../../..")
const seedSkill = (path: string) =>
  join(repoRoot, "images/opencode/seed/skills", path)
// Prose writes the windows the way a person reads them ("1,000,000 chars").
const readable = (value: number) => value.toLocaleString("en-US")
// The plugin directory routes to task guides and two larger references.
const pluginPagesRef = "plugin/reference/dashboard-pages.md"
const pluginManifestRef = "plugin/reference/manifest-fields.md"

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
  test("voice snippets leave the time limit to the host approval dialog", () => {
    for (const path of [
      seedSkill("plugin-creator/reference/shell-surfaces.md"),
      join(repoRoot, "examples/floating-voice/CONFIG.md"),
    ]) {
      const snippets = [...readFileSync(path, "utf8").matchAll(/openbot\.voice\.start\(\{([^}]*)\}\)/g)]
      expect(snippets.length).toBeGreaterThan(0)
      for (const [, options] of snippets) expect(options).not.toContain("maxDurationSeconds")
    }
  })

  test("the creator guide shows both FAB calls and a valid opt-in widget", () => {
    const guide = readFileSync(seedSkill("plugin-creator/reference/shell-surfaces.md"), "utf8")
    for (const call of ["openbot.fab.show(id)", "openbot.fab.hide(id)"]) {
      expect(guide).toContain(call)
      expect(readFileSync(seedSkill("plugin-creator/SKILL.md"), "utf8")).toContain(call)
    }
    const snippet = guide.split("### Opt-in and runtime visibility in Classic")[1]?.split("```json\n")[1]?.split("```")[0]
    const fragment = JSON.parse(snippet ?? "")
    const example = JSON.parse(readFileSync(join(repoRoot, "examples/floating-voice/open-bot.plugin.json"), "utf8"))
    const result = validatePluginManifest({
      ...example, configs: fragment.configs,
      dashboard: { ...example.dashboard, ...fragment.dashboard },
    })
    if (!result.ok) throw new Error(JSON.stringify(result.issues))
    expect(result.manifest.dashboard?.floating?.[0]?.enabledWhen).toEqual({ setting: "show_orb", equals: true })
  })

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
      pluginPagesRef,
      pluginManifestRef,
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
      pluginPagesRef,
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

  // #292: a vendor renderer that is one published npm file leaves the
  // review windows once its bytes are proven against the npm registry. The
  // exemption is taught where the windows are — the reader chooses a shape
  // there — with the declaration's shape and what validate answers; a card
  // that names the windows and not the way leaves the reader at a rejection.
  test("vendored npm files are taught wherever the review windows are", () => {
    const card = readFileSync(seedSkill("plugin-creator/payloads.md"), "utf8")
    const cli = readFileSync(join(repoRoot, "scripts/ob-plugin.sh"), "utf8")
    const review = readFileSync(
      join(repoRoot, "apps/marketplace/src/lib/security.ts"),
      "utf8",
    )
    const marketplaceReadme = readFileSync(
      join(repoRoot, "apps/marketplace/README.md"),
      "utf8",
    )
    const surfaces: [string, string][] = [
      [card, "plugin-creator/payloads.md"],
      [
        readFileSync(seedSkill("plugin-creator/shape.md"), "utf8"),
        "plugin-creator/shape.md",
      ],
      [
        readFileSync(seedSkill("plugin-creator/pages-theme.md"), "utf8"),
        "plugin-creator/pages-theme.md",
      ],
      [
        readFileSync(seedSkill("plugin-creator/manifest.md"), "utf8"),
        "plugin-creator/manifest.md",
      ],
      [readFileSync(seedSkill(pluginManifestRef), "utf8"), pluginManifestRef],
      [readFileSync(seedSkill(pluginPagesRef), "utf8"), pluginPagesRef],
      [cli, "scripts/ob-plugin.sh"],
      [
        readFileSync(
          join(repoRoot, "apps/doc/src/pages/docs/plugins.mdx"),
          "utf8",
        ),
        "plugins.mdx",
      ],
      [marketplaceReadme, "apps/marketplace/README.md"],
    ]
    for (const [doc, name] of surfaces) {
      expect(doc, name).toContain("vendored: {name, version, path}")
      expect(doc, name).toContain("npm registry")
    }
    // The declaration's rules are the validator's: a package, one exact
    // version, a file inside it.
    expect(card).toContain("never a range or a tag")
    expect(card).toContain("`version` one exact version")
    // Every verdict the CLI can answer is reported in the card, in the
    // words the CLI prints.
    expect(cli).toContain("verified|mismatch|unavailable)")
    for (const state of ["verified", "mismatch", "unavailable"])
      expect(card).toContain(`\`${state}\``)
    expect(card).toContain("no `vendored` in the answer")
    expect(card).toContain("not counted (vendored katex@0.19.1 dist/katex.mjs")
    expect(cli).toContain('"not counted"')
    expect(cli).toContain(
      "(vendored $(v_field '.name')@$(v_field '.version') $(v_field '.path'), sha256 $(short_digest",
    )
    expect(card).toContain("remove `vendored` or restore the published file")
    expect(cli).toContain(
      'remove \\"vendored\\" from the entry or restore the published file',
    )
    // The trust floor is the verifier's constant, in the card and in the
    // prompt the model reads.
    expect(card).toContain(
      `version must be at least ${VENDORED_MIN_AGE_DAYS} days old`,
    )
    expect(card).toContain(
      "A package published yesterday can be your own upload",
    )
    // The prompt interpolates the same constant the card states.
    expect(review).toContain(
      "published version at least $" + "{VENDORED_MIN_AGE_DAYS} days old",
    )
    expect(review).toContain(
      "it says nothing about whether the code is harmless",
    )
    // What may be vendored is the card's first rule.
    expect(card).toContain("`exec: false`")
    expect(card).toContain("`CONFIG.md`")
    expect(card).toContain("each `source` is declared once")
    // The notes the review keeps are the same in the card and in the review.
    for (const title of [
      "Vendored file not read: verified against the npm registry",
      "Vendored file not exempt: reviewed as an ordinary payload",
    ]) {
      expect(review).toContain(`title: "${title}"`)
      expect(card).toContain(`\`${title}\``)
    }
    // The card says what the code does for each of the three outcomes: an
    // unvouched file is an ordinary payload, not an error; an outage is
    // retried; a changed byte fails.
    expect(card).toContain("**Not vouched for**")
    expect(card).toContain("ordinary payload")
    expect(card).toContain("A registry that cannot be reached is retried")
    expect(card).toContain("**A changed byte**")
    expect(review).toContain('| "registry"')
    expect(marketplaceReadme).toContain("never read by the model")
    expect(marketplaceReadme).toContain(
      "is an ordinary payload under the ordinary",
    )
    // The trust floor, what may declare, and the fate of a file the registry
    // did not vouch for, on the three surfaces that summarize the way: the
    // card, the docs site and the scaffold's quick reference — the last two
    // point at the card for the rest.
    for (const name of [
      "plugin-creator/payloads.md",
      "plugins.mdx",
      "scripts/ob-plugin.sh",
    ]) {
      const doc = surfaces.find(([, named]) => named === name)?.[0] ?? ""
      expect(doc, name).toContain(`${VENDORED_MIN_AGE_DAYS} days`)
      expect(doc, name).toContain("exec: false")
      expect(doc, name).toContain("ordinary payload")
      if (name !== "plugin-creator/payloads.md")
        expect(doc, name).toContain("payloads.md")
    }
  })

  // An example an agent may paste is JSON, or it is a trap: the card's
  // vendored entry once carried a key without its quotes.
  test("every JSON block of the payloads card parses, and its examples validate", () => {
    const card = readFileSync(seedSkill("plugin-creator/payloads.md"), "utf8")
    const blocks = [...card.matchAll(/```json\n([\s\S]*?)```/g)].map(
      (match) => match[1] ?? "",
    )
    expect(blocks.length).toBeGreaterThanOrEqual(2)
    for (const block of blocks)
      expect(() => JSON.parse(block), block).not.toThrow()
    const entry = JSON.parse(blocks[0] ?? "{}")
    expect(entry).toMatchObject({
      name: "katex.mjs",
      exec: false,
      vendored: { name: "katex", version: "0.19.1", path: "dist/katex.mjs" },
    })
    // The entry validates where the validator would meet it.
    const around = validatePluginManifest({
      id: "lazy-demo",
      name: "Lazy demo",
      version: "0.1.0",
      description: "The vendored entry, in a manifest.",
      author: "open-bot agent",
      repo: "OWNER/lazy-demo",
      category: "utilities",
      tags: [],
      files: [
        { name: "server.ts", source: "server/server.ts" },
        { name: "index.html", source: "server/index.html", exec: false },
        entry,
      ],
      dashboard: {
        pages: { entry: "server.ts", ui: "server/index.html" },
      },
    })
    expect(around.ok, JSON.stringify(around)).toBe(true)
    // The whole-manifest example validates as it stands.
    const example = validatePluginManifest(JSON.parse(blocks[1] ?? "{}"))
    expect(example.ok, JSON.stringify(example)).toBe(true)
  })

  // #297: validate's verdict is its last line only. Every surface that tells
  // the agent how to read validate must name the outcomes.
  test("the viking skill teaches the upload path, the archive rule and the limit", () => {
    const skill = readFileSync(seedSkill("viking/SKILL.md"), "utf8")
    expect(skill).toContain("openviking_add_resource(path=")
    expect(skill).toContain("curl -sS -F file=@")
    expect(skill).toContain("openviking_read")
    expect(skill).toContain("tar czf")
    expect(skill).toContain("git clone")
    expect(skill).toContain("Never pass `add_type`")
    expect(skill).toContain("only for Connector sources")
    // The route's tier (apps/control/src/body-limit.ts: LARGE_ROUTE_BODY_MAX).
    expect(skill).toContain("140 MiB")
    expect(skill).toContain("entire multipart request")
    expect(skill).toContain("archive --format=tar.gz")
    const agents = readFileSync(
      join(repoRoot, "images/opencode/seed/AGENTS.md"),
      "utf8",
    )
    expect(agents).toContain(
      "Load `viking` to import a file, directory or repository",
    )
  })

  test("the skills teach validate's single outcome line", () => {
    const cli = readFileSync(join(repoRoot, "scripts/ob-plugin.sh"), "utf8")
    expect(cli).toContain('outcome="valid with warnings"')
    expect(cli).toContain('outcome="rejected for publish: $reason"')
    expect(cli).toContain('outcome="unverified: $reason"')
    for (const doc of [
      "plugin/validate.md",
      "plugin-creator/pages-theme.md",
      "plugin-creator/testing.md",
      "plugin-creator/publish.md",
    ]) {
      const text = readFileSync(seedSkill(doc), "utf8")
      expect(text, doc).toContain("rejected for publish")
      expect(text, doc).toContain("unverified")
      expect(text, doc).toContain("valid with warnings")
    }
    // `unverified` has two causes and each skill that names the outcome
    // names both: a plane that did not answer, and one that refused the
    // check (the reason says which).
    for (const doc of [
      "plugin/validate.md",
      "plugin-creator/pages-theme.md",
      "plugin-creator/testing.md",
      "plugin-creator/publish.md",
    ]) {
      const text = readFileSync(seedSkill(doc), "utf8")
      expect(text, doc).toMatch(/unverified: <reason>[^\n]{0,160}refused/)
    }
    // The lazy-payload card is reachable from the index.
    expect(
      readFileSync(seedSkill("plugin-creator/SKILL.md"), "utf8"),
    ).toContain("payloads.md")
    expect(readFileSync(seedSkill("plugin/SKILL.md"), "utf8")).toContain(
      "payloads.md",
    )
  })

  // Chat actions and the synced database: every surface an author reads
  // names both, states the limits the engines enforce, and ships manifest
  // snippets that validate.
  test("chat actions and the synced database are taught with their limits", () => {
    const mdx = readFileSync(
      join(repoRoot, "apps/doc/src/pages/docs/plugins.mdx"),
      "utf8",
    )
    const pluginPages = readFileSync(seedSkill(pluginPagesRef), "utf8")
    const card = readFileSync(seedSkill("plugin-creator/panels.md"), "utf8")
    const cli = readFileSync(join(repoRoot, "scripts/ob-plugin.sh"), "utf8")
    for (const [doc, name] of [
      [pluginPages, pluginPagesRef],
      [card, "plugin-creator/panels.md"],
      [cli, "scripts/ob-plugin.sh"],
      [mdx, "plugins.mdx"],
    ] as const) {
      for (const field of [
        "dashboard.actions",
        "dashboard.database",
        "window.openbot",
      ]) {
        expect(doc.includes(field), `${name}: ${field}`).toBe(true)
      }
    }
    // The card is reachable from its index and from the page card.
    for (const path of [
      "plugin-creator/SKILL.md",
      "plugin-creator/pages-theme.md",
      "plugin-creator/manifest.md",
    ]) {
      expect(readFileSync(seedSkill(path), "utf8")).toContain("panels.md")
    }
    const limits = [
      readable(PLUGIN_DB_CHANGE_ROWS_MAX),
      readable(PLUGIN_DB_ROWS_MAX),
      String(PLUGIN_DB_STMTS_MAX),
      `${PLUGIN_DB_SIZE_MAX_MB} MB`,
      `${PLUGIN_DB_TIMEOUT_MS / 1000} s`,
      "64 KB",
    ]
    for (const [doc, name] of [
      [pluginPages, pluginPagesRef],
      [card, "plugin-creator/panels.md"],
      [mdx, "plugins.mdx"],
    ] as const) {
      for (const limit of limits) {
        expect(doc.includes(limit), `${name}: ${limit}`).toBe(true)
      }
      expect(doc, `${name}: private backups`).toContain(
        "desktop backup includes",
      )
      expect(doc, `${name}: shared backups`).toContain(
        "with the control database",
      )
    }
    // The files live where the docs say, and uninstall removes them.
    const control = (file: string) =>
      readFileSync(join(repoRoot, "apps/control/src", file), "utf8")
    expect(control("plugin-db.ts")).toContain('"plugin-db"')
    expect(control("plugins-apply.ts")).toContain(
      "deletePluginDatabase(user.id, row.pluginId)",
    )
  })

  // The round trip of the plugin skills: the desktop agent cannot reach the
  // chat's button, its pane or window.openbot — they exist only in the user's
  // dashboard — so every surface that teaches the feature says so, hands over
  // the stub that tests the page's data logic without the control plane, and
  // refuses the guard that is open while no owner token is configured.
  test("the chat-action surface is taught with the test an agent can run", () => {
    const card = readFileSync(seedSkill("plugin-creator/panels.md"), "utf8")
    const pluginSkill = readFileSync(seedSkill(pluginPagesRef), "utf8")
    const testing = readFileSync(seedSkill("plugin-creator/testing.md"), "utf8")
    const stress = readFileSync(seedSkill("stress-test/SKILL.md"), "utf8")
    const mdx = readFileSync(
      join(repoRoot, "apps/doc/src/pages/docs/plugins.mdx"),
      "utf8",
    )
    for (const [doc, name] of [
      [card, "plugin-creator/panels.md"],
      [pluginSkill, pluginPagesRef],
      [testing, "plugin-creator/testing.md"],
      [stress, "stress-test/SKILL.md"],
      [mdx, "plugins.mdx"],
    ] as const) {
      // The button is the user's click: the dashboard is out of the
      // desktop's reach, and no doc may tell the agent to press it.
      expect(doc.includes("cannot open"), `${name}: out of reach`).toBe(true)
    }
    for (const [doc, name] of [
      [card, "plugin-creator/panels.md"],
      [pluginSkill, pluginPagesRef],
      [stress, "stress-test/SKILL.md"],
      [mdx, "plugins.mdx"],
    ] as const) {
      expect(doc.includes("ob-plugin owner-token"), `${name}: owner rung`).toBe(
        true,
      )
    }
    // The stub is the bridge's shape, and the card's test reads the declared
    // tables off the manifest.
    expect(card).toContain("export function openbotStub(")
    expect(card).toContain("manifest.dashboard.database.tables")
    expect(card).toContain("setThread(")
    // The owner guard is the exact token only — stated in panels.md for raw
    // servers, and enforced by @open-bot/plugin-server in the reference plugin.
    const exact =
      /expectedOwner !== "" &&\s+expectedOwner !== "dev-preview" &&\s+req\.headers\.get\("x-open-bot-owner-token"\) === expectedOwner/
    expect(card).toContain("authorized(req) ||")
    expect(card).toMatch(exact)
    expect(card).toContain("open while no owner token is configured")
    const example = readFileSync(
      join(repoRoot, "examples/stock-dashboard/server/server.ts"),
      "utf8",
    )
    expect(example).toContain('from "@open-bot/plugin-server"')
    expect(example).toContain("definePluginServer(")
    expect(example).toContain("servePlugin(")
    // The seed working rules and the creator's trigger name the surface.
    const seedAgents = readFileSync(
      join(repoRoot, "images/opencode/seed/AGENTS.md"),
      "utf8",
    )
    expect(seedAgents).toContain("chat action buttons")
    expect(seedAgents).toContain("including a chat action button")
  })

  test("the manifest snippets for actions and the database validate", () => {
    const base = {
      id: "notes-pro",
      name: "Notes Pro",
      version: "1.0.0",
      description: "Notes beside the conversation.",
      author: "open-bot",
      repo: "shpaw415/open-bot-plugin-notes-pro",
      category: "utilities",
      tags: [],
    }
    const pluginPages = readFileSync(seedSkill(pluginPagesRef), "utf8")
    const json = (text: string) =>
      [...text.matchAll(/```json\n([\s\S]*?)```/g)].map(
        (match) => match[1] ?? "",
      )
    const snippets = [
      ...json(readFileSync(seedSkill("plugin-creator/panels.md"), "utf8")),
      ...json(
        pluginPages.slice(
          pluginPages.indexOf("## Chat actions, thread context"),
        ),
      ),
    ]
    expect(snippets.length).toBeGreaterThanOrEqual(3)
    for (const snippet of snippets) {
      const dashboard = (JSON.parse(snippet) as { dashboard: unknown })
        .dashboard
      const result = validatePluginManifest({
        ...base,
        files: [
          { name: "server.ts", source: "server/server.ts", exec: true },
          { name: "index.html", source: "server/index.html", exec: false },
        ],
        dashboard,
      })
      expect(result.ok, JSON.stringify(result)).toBe(true)
    }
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
    for (const doc of [pluginPagesRef, "plugin-creator/pages-theme.md"]) {
      const text = readFileSync(seedSkill(doc), "utf8")
      expect(text, doc).toContain("alwaysOn")
      expect(text, doc).toContain("startTimeoutSeconds")
      // The readiness contract: a 503 from /healthz keeps the start waiting.
      expect(text, doc).toMatch(/healthz[^\n]*503/)
      // And the boundary of "always on": never a wake, never a keep-awake.
      expect(text, doc).toMatch(/never wakes a sleeping desktop/)
    }
  })

  // ---- The truth pass: prose facts pinned to the code that implements them.
  // `cites` prints the missing sentence, never the whole skill.
  const cites = (text: string, needle: string) =>
    expect(text.includes(needle), needle).toBe(true)
  const control = (file: string) =>
    readFileSync(join(repoRoot, "apps/control/src", file), "utf8")
  const guide = (name: string) =>
    readFileSync(seedSkill(`plugin/${name}.md`), "utf8")
  const install = guide("install")
  const validate = guide("validate")
  const reviewStatus = guide("review-status")
  const pluginPages = readFileSync(seedSkill(pluginPagesRef), "utf8")
  const pluginManifest = readFileSync(seedSkill(pluginManifestRef), "utf8")
  const cliSource = readFileSync(join(repoRoot, "scripts/ob-plugin.sh"), "utf8")
  const obPluginMdx = readFileSync(
    join(repoRoot, "apps/doc/src/pages/docs/ob-plugin.mdx"),
    "utf8",
  )

  test("the install policy is described the way the CLI behaves", () => {
    // The CLI stops a non-interactive install on the permission list and
    // asks for --yes; the server accepts that confirmation under "manual".
    cites(
      cliSource,
      "install needs confirmation but stdin is not a terminal — re-run with --yes",
    )
    cites(
      control("plugins.ts").replace(/\s+/g, " "),
      'body.preview !== true && !confirm && (currentPolicy === "manual" || needsMessageConsent(',
    )
    cites(install, "re-run with `--yes` once they agree")
    // The two sentences that were wrong: a dialog the agent never shows,
    // and a flag said to work only under another policy.
    expect(install.includes("shows the user a consent dialog")).toBe(false)
    expect(install.includes("skips only when the policy allows it")).toBe(false)
  })

  test("the guard cron is not said to survive an uninstall", () => {
    // applyPluginUninstall sweeps every `plugin:<id>:*` job — the guard's.
    cites(
      control("plugins-apply.ts"),
      // (assembled, so the pinned `${` is not read as a template placeholder)
      "job.name.startsWith(`plugin:" + "$" + "{row.pluginId}" + ":`)",
    )
    cites(
      guide("guard"),
      "Uninstalling the plugin deletes it with every other `plugin:NAME:*` job",
    )
    expect(guide("guard").includes("survives uninstalling the plugin")).toBe(
      false,
    )
    cites(obPluginMdx, "also sweeps leftover plugin:<id>:* cron jobs")
  })

  test("a plugin dashboard lives in Apps, not in a drawer's Dashboards list", () => {
    cites(
      readFileSync(join(repoRoot, "apps/web/src/routes.ts"), "utf8"),
      'segments[0] === "apps" || segments[0] === "dashboards"',
    )
    cites(pluginPages, "the dashboard's Apps view (`/apps`")
    for (const doc of [
      guide("status"),
      pluginPages,
      readFileSync(seedSkill("plugin-creator/pages-theme.md"), "utf8"),
      readFileSync(
        join(repoRoot, "examples/stock-dashboard/README.md"),
        "utf8",
      ),
    ]) {
      for (const stale of [
        "workspace drawer",
        "Dashboards list",
        "Dashboards view",
      ]) {
        expect(doc.includes(stale), `${stale}`).toBe(false)
      }
    }
  })

  test("what a cron script may assume is the scheduler's own constants", () => {
    const cron = control("cron.ts")
    const number = (source: string, name: string) =>
      Number(
        new RegExp(`${name} = ([\\d_]+)`).exec(source)?.[1].replace(/_/g, ""),
      )
    expect(number(cron, "SCRIPT_TIMEOUT_MS")).toBe(120_000)
    expect(number(cron, "SCRIPT_OUTPUT_LIMIT")).toBe(12_000)
    // The scheduler feeds the script to bash on stdin, in the workspace.
    cites(control("docker.ts"), '"/home/agent/workspace"')
    cites(control("docker.ts"), '"bash",')
    // `auto` strips the marker lines and hands the agent the rest.
    cites(cron, "!line.trimStart().startsWith(CRON_AGENT_MARKER)")
    cites(cron, "The script finished with no output.")
    const validator = readFileSync(join(import.meta.dir, "manifest.ts"), "utf8")
    cites(validator, "cron.everySeconds must be 60-31536000")
    const toolsCron = readFileSync(
      seedSkill("plugin-creator/tools-cron.md"),
      "utf8",
    )
    for (const doc of [pluginManifest, toolsCron]) {
      // The scheduler stops waiting; it does not stop the script (the
      // timeout kills the exec client only — docker.ts `proc.kill()`).
      cites(doc, "waits 2 minutes")
      expect(doc.includes("killed after 2 minutes")).toBe(false)
      cites(doc, "12,000")
      cites(doc, "60–31,536,000")
      cites(doc, "fed to bash on stdin")
    }
    cites(toolsCron, "posts on every fire")
  })

  test("the MCP PATH the skill quotes is the one the installer applies", () => {
    const path = /MCP_AGENT_PATH =\s*\n?\s*"([^"]+)"/.exec(
      control("mcp.ts"),
    )?.[1]
    expect(path).toBeTruthy()
    cites(pluginManifest, `(\`${path}\`)`)
  })

  test("doctor is described by what it runs", () => {
    const doctor = cliSource.slice(
      cliSource.indexOf("\n  doctor)"),
      cliSource.indexOf("\n  search)"),
    )
    cites(doctor, "ob-sandbox check --loopback")
    cites(doctor, "ob-sandbox run --loopback --copy -- bun --install=disable")
    cites(doctor, "possible personal information in plugin files")
    cites(doctor, "dashboard_ui_check")
    const uiCheck = cliSource
      .split("dashboard_ui_check() {")[1]!
      .split("\n}")[0]!
    cites(uiCheck, "bun build --compile --target=browser")
    cites(uiCheck, "/opt/open-bot/react-build.js")
    cites(validate, "the plugin's own `bun test`")
    cites(validate, "possible personal information")
    cites(validate, "dashboard UI build against the 32 MB cap")
    // A missing HTML file fails the gate; it is not one of the warnings.
    cites(
      validate,
      "fails the gate (`not ready`) when an HTML file is missing from `files[]`",
    )
    expect(validate.includes("HTML files missing from `files[]`")).toBe(false)
  })

  test("a plain publish registers; only --dev does the git work", () => {
    cites(obPluginMdx, "only `--dev` does the commit")
    expect(
      obPluginMdx.includes("`ob-plugin publish DIR` — commits, pushes, tags"),
    ).toBe(false)
    cites(
      validate,
      "Publishing requires the manifest to be on GitHub at the matching release tag",
    )
  })

  test("the review is two passes and retries its own transient failures", () => {
    cites(
      readFileSync(
        join(repoRoot, "apps/marketplace/src/lib/security.ts"),
        "utf8",
      ),
      '["security", "privacy"]',
    )
    cites(reviewStatus, "Two passes run, security and privacy")
    cites(reviewStatus, "the CLI says `retrying`")
    cites(
      readFileSync(seedSkill("plugin-creator/publish.md"), "utf8"),
      "retried by the marketplace on its own",
    )
  })

  test("the webhook secret is taught header-first", () => {
    cites(pluginPages, "`X-Open-Bot-Webhook-Secret` header")
    cites(pluginPages, "`?secret=` still works but is deprecated")
  })

  test("the reference plugin uses @open-bot/plugin-server and the skill's raw example models the page-token guard", () => {
    const example = readFileSync(
      join(repoRoot, "examples/stock-dashboard/server/server.ts"),
      "utf8",
    )
    cites(example, 'from "@open-bot/plugin-server"')
    cites(example, "definePluginServer(")
    cites(example, '"GET /api/notes"')
    cites(
      pluginPages,
      'if (!authorized(req)) return new Response("unauthorized", { status: 401 })',
    )
  })

  test("the stress test runs on a dev tag, never by cutting stable releases", () => {
    const stress = readFileSync(seedSkill("stress-test/SKILL.md"), "utf8")
    cites(stress, "ob-plugin publish ~/plugins-create/NAME --dev")
    expect(stress.includes("gh release create v1.0.1")).toBe(false)
    // The README's example polls a page server: it has to declare one.
    cites(
      readFileSync(join(repoRoot, "README.md"), "utf8"),
      '"dashboard": { "pages": { "entry": "server.ts" }',
    )
  })

  // ---- The general round trip (2026-12-11): the plugin skill is an
  // operator's manual, and its usage half says what the CLI and the control
  // plane do — exit contracts, pause, update, what an uninstall leaves.
  test("the plugin skill is a short directory with a working path to every task", () => {
    const index = guide("SKILL")
    expect(Buffer.byteLength(index, "utf8")).toBeLessThan(2_500)
    expect(index).not.toContain("ob-plugin ")
    expect(index).toContain("~/.config/opencode/skills/plugin/")
    const paths = Array.from(
      index.matchAll(/^[|] [^|]+ [|] `([^`]+\.md)` [|]$/gm),
      (m) => m[1],
    )
    expect(new Set(paths).size).toBe(paths.length)
    for (const path of paths) {
      expect(existsSync(seedSkill(`plugin/${path}`)), path).toBe(true)
    }
    const tasks = readdirSync(seedSkill("plugin")).filter(
      (file) => file.endsWith(".md") && file !== "SKILL.md",
    )
    for (const file of [
      ...tasks,
      "reference/manifest-fields.md",
      "reference/dashboard-pages.md",
      "../plugin-creator/SKILL.md",
      "../plugin-creator/review.md",
      "../plugin-creator/testing.md",
      "../plugin-creator/publish.md",
    ])
      expect(paths).toContain(file)
    for (const file of tasks) {
      const body = readFileSync(seedSkill(`plugin/${file}`), "utf8")
      const links = body.matchAll(/\]\(([^)]+\.md)\)/g)
      for (const [, link] of links) {
        expect(
          existsSync(seedSkill(`plugin/${link}`)),
          `${file} → ${link}`,
        ).toBe(true)
      }
    }
    expect(validate).toContain("never print the whole file")
    expect(pluginManifest).toContain("never print the whole file")
    expect(validate).not.toContain("read it before writing any field")
    const creator = readFileSync(seedSkill("plugin-creator/SKILL.md"), "utf8")
    expect(creator).toContain("reference/manifest-fields.md")
    expect(creator).toContain("reference/dashboard-pages.md")
  })

  test("plugin planning and both skill indexes lead to valid personal project grants", () => {
    const creator = (file: string) =>
      readFileSync(seedSkill(`plugin-creator/${file}.md`), "utf8")
    expect(guide("SKILL")).toContain("`../plugin-creator/projects.md`")
    expect(pluginManifest).toContain("](../../plugin-creator/projects.md)")
    for (const file of ["SKILL", "directive", "manifest", "server"])
      expect(creator(file), file).toContain("](projects.md)")
    expect(creator("directive")).toContain("permissions.projects")
    expect(creator("reference/manifest-advanced")).toContain("](../projects.md)")

    const card = creator("projects")
    const snippet = /```json\n([\s\S]*?)```/.exec(card)?.[1]
    if (!snippet) throw Error("Missing personal projects manifest example")
    const app = JSON.parse(
      readFileSync(join(repoRoot, "examples/stock-dashboard/open-bot.plugin.json"), "utf8"),
    )
    const result = validatePluginManifest({ ...app, ...JSON.parse(snippet) })
    if (!result.ok) throw Error(JSON.stringify(result.issues))
    expect(result.manifest.compatibility?.minApiVersion).toBe("1.11.0")
    expect(result.manifest.permissions?.projects).toEqual(["read", "create", "edit"])
    const routes = /```ts\n([\s\S]*?)```/.exec(card)?.[1]
    for (const method of ["list", "create", "edit"])
      expect(routes).toContain(`ctx.projects.${method}(`)
    expect(card).toContain('auth: "owner"')
  })

  test("both plugin indexes lead to dashboard controls that validate on an app scaffold", () => {
    const card = "dashboard-actions.md"
    expect(guide("SKILL")).toContain(`../plugin-creator/${card}`)
    expect(readFileSync(seedSkill("plugin-creator/SKILL.md"), "utf8")).toContain(card)
    const text = readFileSync(seedSkill(`plugin-creator/${card}`), "utf8")
    const snippet = /```json\n([\s\S]*?)```/.exec(text)?.[1]
    if (!snippet) throw Error("Missing dashboard actions example")
    const fields = JSON.parse(snippet)
    const app = JSON.parse(
      readFileSync(join(repoRoot, "examples/voice-tools/open-bot.plugin.json"), "utf8"),
    )
    const result = validatePluginManifest({
      ...app,
      ...fields,
      dashboard: { pages: app.dashboard.pages, tabs: app.dashboard.tabs, ...fields.dashboard },
    })
    if (!result.ok) throw Error(JSON.stringify(result.issues))
    expect(fields.permissions).toEqual({
      dashboardActions: ["open.chat", "chat.dictate", "chat.readMessage"],
    })
    expect(result.manifest.dashboard?.contributions).toContainEqual({
      command: "listen", slot: "chat.message.controls",
    })
  })

  test("both plugin indexes lead to embedded dashboards & composable modals that validate (API 1.9.0)", () => {
    const card = "embedded-dashboards.md"
    expect(guide("SKILL")).toContain(`../plugin-creator/${card}`)
    expect(readFileSync(seedSkill("plugin-creator/SKILL.md"), "utf8")).toContain(card)
    const text = readFileSync(seedSkill(`plugin-creator/${card}`), "utf8")
    const snippet = /```json\n([\s\S]*?)```/.exec(text)?.[1]
    if (!snippet) throw Error("Missing embedded dashboards manifest example")
    const fields = JSON.parse(snippet)
    const app = JSON.parse(
      readFileSync(join(repoRoot, "examples/embedded-dashboards/open-bot.plugin.json"), "utf8"),
    )
    const standalone = validatePluginManifest(app)
    if (!standalone.ok) throw Error(JSON.stringify(standalone.issues))
    expect(standalone.manifest.compatibility?.minApiVersion).toBe("1.9.0")
    expect(standalone.manifest.dashboard?.modals).toContainEqual({
      id: "quick-summary",
      title: "KPI Summary",
      tab: "summary",
    })
    const merged = validatePluginManifest({
      ...app,
      ...fields,
      dashboard: { pages: app.dashboard.pages, ...fields.dashboard },
    })
    if (!merged.ok) throw Error(JSON.stringify(merged.issues))
    expect(merged.manifest.dashboard?.modals).toContainEqual({
      id: "compare",
      title: "Combined Overview",
      path: "/compare",
      width: 960,
      height: 680,
    })
  })

  test("both plugin indexes lead to a valid inline renderer example", () => {
    const creator = readFileSync(seedSkill("plugin-creator/SKILL.md"), "utf8")
    expect(creator).toContain("../plugin/chat-renderers.md")
    expect(guide("SKILL")).toContain("`chat-renderers.md`")
    const text = guide("chat-renderers")
    const snippet = /```json\n([\s\S]*?)```/.exec(text)?.[1]
    if (!snippet) throw Error("Missing chat renderer manifest example")
    const example = JSON.parse(
      readFileSync(join(repoRoot, "examples/chat-renderers/open-bot.plugin.json"), "utf8"),
    )
    const result = validatePluginManifest({ ...example, ...JSON.parse(snippet) })
    if (!result.ok) throw Error(JSON.stringify(result.issues))
    expect(result.manifest.chat?.renderers[0]?.entry).toBe("view/lines.html")
    for (const { languages } of example.chat.renderers)
      for (const language of languages) expect(text).toContain("```" + language + "\n")
  })

  test("plugin tasks hand off to the right approval and recovery steps", () => {
    const find = guide("find")
    expect(find).toContain("build it with the **`plugin-creator`** skill")
    expect(find).not.toContain("Implement: fill the manifest")
    expect(find).toContain("](install.md)")
    expect(find).toContain("](../plugin-creator/SKILL.md)")
    expect(install).toContain("](audit.md)")
    expect(install).toContain("](configure.md)")
    expect(install).toContain("ob-plugin install-status OPERATION")
    expect(install).toContain("Do not reinstall while the operation runs")
    expect(guide("configure")).toContain("](../secret/SKILL.md)")
    expect(guide("update")).toContain("](../pack/SKILL.md)")
    expect(guide("update")).toContain("](install.md)")
    expect(guide("guard")).toContain("never execute code")
    expect(
      readFileSync(seedSkill("plugin-creator/testing.md"), "utf8"),
    ).toContain("](../plugin/install.md)")
    expect(guide("audit")).toContain("Only the human can vote")
    const publish = readFileSync(seedSkill("plugin-creator/publish.md"), "utf8")
    for (const next of [
      "validate",
      "review-status",
      "audit",
      "install",
      "guard",
    ])
      expect(publish).toContain(`](../plugin/${next}.md)`)
  })

  test("using a plugin is taught with what the CLI and the control plane do", () => {
    const review = cliSource.slice(
      cliSource.indexOf("\n  review)"),
      cliSource.indexOf("\n  search)"),
    )
    // install / update: 0 installed, 1 failed, 2 not done and not failed.
    cites(cliSource, "re-run with --yes")
    cites(cliSource, "install completion is not verified")
    cites(install, "**0** — installed")
    cites(install, "**1** — failed")
    cites(install, "**2** — not done and not failed")
    cites(cliSource, "buying is a human step")
    // review answers with its exit code: 3 is still in flight.
    cites(review, "review still in flight")
    expect(review).toContain("exit 3")
    cites(reviewStatus, "0 is `pass`")
    cites(reviewStatus, "3 still in flight")
    // What `ob-plugin list` marks, and the pause / retry commands.
    const status = guide("status")
    for (const marker of [
      "(disabled)",
      "(team pack)",
      "(pack removed)",
      "(setup failed — ob-plugin setup ",
      "(skill sync warning — re-run the install)",
      "(install warning — check Config → Plugins)",
    ]) {
      cites(cliSource, marker)
      cites(status, marker)
    }
    // An install a team pack provides is updated from the pack, and the CLI
    // says so instead of answering "up to date" or reinstalling over it.
    cites(cliSource, "is managed by a team pack: its version is the pack's")
    cites(
      cliSource,
      "ob-pack update <pack ID> $plugin_id moves it for every recipient",
    )
    cites(guide("update"), "ob-pack update <pack> <id>")
    cites(guide("update"), "never by reinstalling here")
    cites(install, "`ob-plugin setup <id>` re-runs it")
    cites(guide("remove"), "ob-plugin disable weather-pro")
    // Disable is deep and reversible, and stops the page server; the chat's
    // action buttons follow the enabled flag.
    cites(
      control("plugins-apply.ts"),
      "pauses its cron jobs, unloads its skills from OpenViking, and drops its",
    )
    cites(
      readFileSync(join(repoRoot, "apps/web/src/plugin-actions.tsx"), "utf8"),
      "if (!plugin.enabled) continue",
    )
    cites(guide("remove"), "ob-plugin enable weather-pro` restores it")
    // The auto-update policy is the two values the control plane stores.
    cites(control("plugins.ts"), 'AUTO_UPDATES = ["off", "stable"] as const')
    cites(guide("update"), "`off` by default, or `stable`")
    // An uninstall reverses the install and leaves what the plugin's own
    // server persisted — nothing in the apply engine touches that folder.
    cites(
      control("plugins-apply.ts"),
      "deletePluginDatabase(user.id, row.pluginId)",
    )
    expect(control("plugins-apply.ts")).not.toContain("pages-data")
    cites(guide("remove"), "~/.open-bot/pages-data/<id>/")
    // Three report paths, each with its job: a used plugin's defect is an
    // ob-improve report (deduped, tracked); ob-plugin issue is the direct
    // GitHub write-up; a local checkout's findings go to ob-report.
    cites(guide("report"), "ob-improve add --plugin <id>")
    cites(guide("report"), "rate-limited, not deduped")
    expect(guide("report").includes("prefer `ob-plugin issue`")).toBe(false)
    cites(control("plugins.ts"), '"too many issues filed, try again later"')
  })

  test("the plugin creator persona and skill require a review council before using or publishing", () => {
    const personas = control("personas.ts")
    const creatorIndex = readFileSync(
      seedSkill("plugin-creator/SKILL.md"),
      "utf8",
    )
    const review = readFileSync(seedSkill("plugin-creator/review.md"), "utf8")
    const testing = readFileSync(seedSkill("plugin-creator/testing.md"), "utf8")
    const publish = readFileSync(seedSkill("plugin-creator/publish.md"), "utf8")
    const stress = readFileSync(seedSkill("stress-test/SKILL.md"), "utf8")
    cites(personas, "review council")
    cites(personas, "review.md")
    cites(personas, "Before executing any plugin code")
    cites(personas, "UI/UX for any dashboard or textbox buttons/renderers")
    for (const [doc, name] of [
      [creatorIndex, "plugin-creator/SKILL.md"],
      [review, "plugin-creator/review.md"],
      [testing, "plugin-creator/testing.md"],
      [publish, "plugin-creator/publish.md"],
      [guide("find"), "plugin/find.md"],
    ] as const) {
      if (name !== "plugin-creator/review.md")
        expect(doc, name).toContain("review.md")
      expect(doc, name).toContain("Security")
      expect(doc, name).toContain("Good practices")
      expect(doc, name).toContain("UI/UX")
      expect(doc, name).toContain("dashboard")
    }
    cites(stress, "review.md")
    for (const action of ["start", "finish", "check"]) {
      cites(review, `ob-plugin council ${action}`)
      cites(cliSource, `ob-plugin council ${action}`)
    }
    cites(testing, "ob-vnc --session SESSION capture --content")
    cites(testing, "simulator capture")
    expect(testing).not.toContain("--entry ~/plugins-create")
    expect(testing).not.toContain("OPEN_BOT_PAGE_TOKEN=dev-preview")
    expect(testing.indexOf("ob-plugin council check")).toBeLessThan(
      testing.indexOf("bun test"),
    )
    expect(stress.indexOf("ob-plugin council check")).toBeLessThan(
      stress.indexOf("ob-plugin publish ~/plugins-create/NAME --dev"),
    )
    cites(review, "ob-thread council close")
    cites(review, "Score: 8.5/10")
    cites(review, "--effort LEVEL")
    cites(review, "Self-review never substitutes")
    cites(review, "No waiver")
    cites(review, "follow the `watchdog` skill")
  })

  test("plugin docs, scaffold, and review council stay in sync on secure WebSocket-first live updates", () => {
    const pagesTheme = readFileSync(
      seedSkill("plugin-creator/pages-theme.md"),
      "utf8",
    )
    const shape = readFileSync(seedSkill("plugin-creator/shape.md"), "utf8")
    const review = readFileSync(seedSkill("plugin-creator/review.md"), "utf8")
    const pluginPages = readFileSync(seedSkill(pluginPagesRef), "utf8")
    const mdx = readFileSync(
      join(repoRoot, "apps/doc/src/pages/docs/plugins.mdx"),
      "utf8",
    )
    const cli = readFileSync(join(repoRoot, "scripts/ob-plugin.sh"), "utf8")

    expect(pagesTheme).toContain("Prioritize WebSockets over polling")
    expect(pagesTheme).toContain('new URL("api/ws", document.baseURI)')
    expect(pagesTheme).toContain("ownerAuthorized(req)")
    expect(shape).toContain("prioritize authenticated WebSockets")
    expect(review).toContain("WebSocket upgrade routes")
    expect(review).toContain("WebSockets preferred over `setInterval` polling")
    expect(pluginPages).not.toContain(
      "WebSocket upgrades carry no tokens on either surface",
    )
    expect(pluginPages).toContain("x-open-bot-page-token")
    expect(pluginPages).toContain("x-open-bot-owner-token")
    expect(mdx).toContain("capped at 32 per plugin")
    expect(cli).toContain('"/api/ws"')
    expect(cli).toContain('new URL("api/ws", document.baseURI)')
  })

  test("scaffold, reference server, and page docs stay in sync on opaque-frame CORS (#395)", () => {
    const pagesTheme = readFileSync(
      seedSkill("plugin-creator/pages-theme.md"),
      "utf8",
    )
    const payloads = readFileSync(
      seedSkill("plugin-creator/payloads.md"),
      "utf8",
    )
    const review = readFileSync(seedSkill("plugin-creator/review.md"), "utf8")
    const pluginPages = readFileSync(seedSkill(pluginPagesRef), "utf8")
    const cli = readFileSync(join(repoRoot, "scripts/ob-plugin.sh"), "utf8")
    const stockServer = readFileSync(
      join(repoRoot, "examples/stock-dashboard/server/server.ts"),
      "utf8",
    )
    const floatingServer = readFileSync(
      join(repoRoot, "examples/floating-voice/server.ts"),
      "utf8",
    )

    // Scaffold and reference examples delegate auth/CORS/development:false to
    // the host-provided @open-bot/plugin-server framework.
    for (const src of [cli, stockServer, floatingServer]) {
      expect(src).toContain('from "@open-bot/plugin-server"')
      expect(src).toContain("definePluginServer(")
      expect(src).toContain("servePlugin(")
    }
    // Legacy raw Bun.serve reference cards keep explicit CORS/OPTIONS guidance.
    for (const src of [pluginPages, payloads]) {
      expect(src).toContain("const withCors =")
      expect(src).toContain('if (req.method === "OPTIONS")')
      expect(src).toContain("development: false")
    }
    expect(pagesTheme).toContain("withCors()")
    expect(pagesTheme).toContain("Origin: null")
    expect(pagesTheme).toContain("Access-Control-Allow-Credentials: true")
    expect(review).toContain("@open-bot/plugin-server")
    expect(review).toContain("non-credentialed wildcard CORS")
  })

  test("the hand-off card says intents need a peer, the simulator has none, and lists the file-handlers route (#404)", () => {
    const card = readFileSync(
      seedSkill("plugin-creator/apps-handoff.md"),
      "utf8",
    )
    const reference = readFileSync(seedSkill(pluginPagesRef), "utf8")
    const simulator = readFileSync(
      join(repoRoot, "scripts/plugin-dev-shell.ts"),
      "utf8",
    )
    expect(card).toContain("split view of the same account")
    expect(card).toContain("has no peers by design")
    expect(card).toContain("returns an unsubscribe function")
    expect(card).toContain(
      "Only `apps.request` and `apps.listIntents` answer `apps_unavailable`",
    )
    expect(card).toContain("apps.open({ extension")
    expect(card).toContain("the user picks")
    expect(card).toContain("GET /api/plugins/file-handlers[?ext=csv]")
    expect(card).toContain('"handlers": [{ "pluginId"')
    expect(reference).toContain("GET /api/plugins/file-handlers[?ext=csv]")
    // The message the card quotes is the one the simulator answers with.
    expect(card).toContain(
      "open a second app in a split view in the installed dashboard",
    )
    expect(simulator).toContain(
      "open a second app in a split view in the installed dashboard",
    )
  })
})
