import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8")
// As the shell reads it: line continuations joined.
const lines = dockerfile
  .replace(/\\\n\s*/g, " ")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith("#"))
const first = (predicate: (line: string) => boolean) =>
  lines.findIndex(predicate)
const last = (predicate: (line: string) => boolean) =>
  lines.findLastIndex(predicate)

const isManifest = (line: string) => /^COPY (\S+\/package\.json) \1$/.test(line)
const install = first(
  (line) => line.startsWith("RUN ") && line.includes(" bun install"),
)
const lastManifest = last(isManifest)
const sources = first((line) => line === "COPY apps ./apps")
const verify = first((line) =>
  line.startsWith("RUN bun install --frozen-lockfile"),
)

// The control image used to copy every source before its single
// `bun install && build`, so any edit re-installed the monorepo. The install
// must see the manifests only.
describe("control image dependency layer", () => {
  test("installs from the manifests, before any source is copied", () => {
    expect(install).toBeGreaterThan(lastManifest)
    expect(lastManifest).toBeGreaterThan(-1)
    expect(install).toBeLessThan(sources)
  })

  test("the install keeps a download cache across builds", () => {
    expect(lines[install]).toContain("--mount=type=cache")
  })

  test("a frozen install follows the sources as the net for a new workspace", () => {
    const lastSource = last((line) => line.startsWith("COPY "))
    expect(verify).toBeGreaterThan(lastSource)
    expect(lines[verify]).toContain("bun run --cwd apps/web build")
  })

  test("every workspace of the repository has its manifest line", () => {
    const root = join(import.meta.dir, "..")
    const manifests = [
      ...readdirSync(join(root, "apps"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `apps/${entry.name}`),
      ...readdirSync(join(root, "apps/workers"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `apps/workers/${entry.name}`),
      ...readdirSync(join(root, "packages"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `packages/${entry.name}`),
    ].filter((dir) => existsSync(join(root, dir, "package.json")))
    expect(manifests.length).toBeGreaterThan(5)
    for (const dir of manifests) {
      expect(lines).toContain(`COPY ${dir}/package.json ${dir}/package.json`)
    }
  })
})
