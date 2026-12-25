import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const patterns = readFileSync(join(import.meta.dir, "../.dockerignore"), "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith("#"))
const index = (pattern: string) => patterns.indexOf(pattern)

// The context root is the repository for all four images, and a pattern is
// anchored there unless it starts with **/. Root-only `node_modules` and
// `dist` let the host's apps/web/dist (hundreds of stale chunks) and nested
// node_modules into the control image, with apps/marketplace/.env beside them.
describe(".dockerignore", () => {
  test("no pattern carries a literal $ (it is not an anchor there)", () => {
    for (const pattern of patterns) {
      expect(pattern).not.toContain("$")
      expect(pattern.endsWith("/")).toBe(false)
    }
  })

  test("dependencies, build output and local files are ignored at any depth", () => {
    for (const pattern of [
      "**/node_modules",
      "**/dist",
      "**/.wrangler",
      "apps/marketplace/.frame-master",
      "**/.git",
      "**/*.log",
      "**/*.sqlite",
      "**/*.sqlite-journal",
      "**/.env*",
      "**/.dev.vars",
      "config/ai.ts",
      "deploy/.env",
      "deploy/hosting",
      "**/.terraform",
      "**/*.tfstate*",
      "**/*.tfvars",
      "**/*.tfvars.json",
      "**/*.tfplan",
    ]) {
      expect(index(pattern)).toBeGreaterThan(-1)
    }
  })

  test("each exception follows the pattern it opens, and nothing after it", () => {
    expect(index("!packages/plugin-server/dist")).toBeGreaterThan(
      index("**/dist"),
    )
    expect(index("packages/plugin-server/dist/*")).toBeGreaterThan(
      index("!packages/plugin-server/dist"),
    )
    expect(index("!packages/plugin-server/dist/index.d.ts")).toBeGreaterThan(
      index("packages/plugin-server/dist/*"),
    )
    for (const example of [
      "!**/.env.example",
      "!**/.env.exemple",
      "!**/.env.sample",
    ]) {
      expect(index(example)).toBeGreaterThan(index("**/.env*"))
    }
  })

  test("no tracked file is left out of the build context", () => {
    // git reads the same pattern shapes. Anything it lists here is a file the
    // repository ships that no image can copy any more.
    const root = join(import.meta.dir, "..")
    const listed = Bun.spawnSync(
      ["git", "ls-files", "-ci", "--exclude-from=.dockerignore"],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    )
    // Outside a checkout there is nothing to cross-check; inside one the
    // command must answer, or the test would pass without checking.
    if (listed.exitCode !== 0) {
      expect(existsSync(join(root, ".git"))).toBe(false)
      return
    }
    expect(listed.stdout.toString().trim()).toBe("")
  })
})
