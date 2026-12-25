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

describe("control image runtime inputs", () => {
  test("the reviewed Docker image supplies the client, Compose and Buildx", () => {
    expect(lines).toContain(
      "FROM docker:28.3.3-cli@sha256:0135662b510037ea581d99c2e5929c5e01185139c0b86986a418bd4da0b98a44 AS cli",
    )
    for (const path of [
      "/usr/local/bin/docker",
      "/usr/local/libexec/docker/cli-plugins/",
    ])
      expect(lines).toContain(`COPY --from=cli ${path} ${path}`)
    expect(dockerfile).not.toContain("download.docker.com")
    expect(dockerfile).toContain("docker compose version")
    expect(dockerfile).toContain("docker buildx version")
  })

  test("the active and recovery compilers match the desktop pins", () => {
    const desktop = readFileSync(
      join(import.meta.dir, "../images/opencode/Dockerfile"),
      "utf8",
    )
    const runtime = lines.find((line) =>
      /^FROM oven\/bun:1\.5\.0@sha256:[a-f0-9]{64}$/.test(line),
    )
    const recovery = lines.find((line) =>
      /^FROM oven\/bun@sha256:[a-f0-9]{64} AS react-v1$/.test(line),
    )
    if (!runtime || !recovery) throw Error("missing control compiler pin")
    expect(desktop).toContain(`${runtime} AS bun-runtime`)
    expect(desktop).toContain(recovery)
    expect(lines).toContain(
      "COPY --from=react-v1 /usr/local/bin/bun /opt/open-bot/react-v1/bun",
    )
  })
})

// The control image used to copy every source before its single
// `bun install && build`, so any edit re-installed the monorepo. The install
// must see the manifests only.
describe("control image dependency layer", () => {
  test("installs from the manifests, before any source is copied", () => {
    expect(install).toBeGreaterThan(lastManifest)
    expect(lastManifest).toBeGreaterThan(-1)
    expect(install).toBeLessThan(sources)
  })

  test("the cached first install requires the exact committed lockfile", () => {
    const lock = lines.indexOf(
      "COPY package.json bun.lock tsconfig.json biome.json ./",
    )
    expect(lock).toBeGreaterThan(-1)
    expect(lock).toBeLessThan(install)
    expect(lines[install]).toContain("--mount=type=cache")
    expect(lines[install]).toEndWith("bun install --frozen-lockfile")
  })

  test("a frozen install follows the sources as the net for a new workspace", () => {
    const lastSource = last((line) => line.startsWith("COPY "))
    expect(verify).toBeGreaterThan(lastSource)
    expect(lines[verify]).toContain("bun run --cwd apps/web build")
  })

  test("the copied manifests and lockfile cover every workspace and dependency", () => {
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

    // A frozen install can still accept a removed direct dependency when
    // another workspace uses the same package. Check declarations too.
    const { workspaces } = Bun.JSONC.parse(
      readFileSync(join(root, "bun.lock"), "utf8"),
    )
    const dirs = ["", ...manifests]
    expect(Object.keys(workspaces).sort()).toEqual(dirs.sort())
    for (const dir of dirs) {
      const manifest = JSON.parse(
        readFileSync(join(root, dir, "package.json"), "utf8"),
      )
      for (const key of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
      ]) {
        expect(workspaces[dir][key] ?? {}, `${dir || "root"} ${key}`).toEqual(
          manifest[key] ?? {},
        )
      }
    }
  })
})
