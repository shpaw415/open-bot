import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { SERVER_FRAMEWORK_VERSION } from "./index"

const pkgRoot = resolve(import.meta.dir, "..")
const repoRoot = resolve(pkgRoot, "../..")
const dtsPath = join(pkgRoot, "dist/index.d.ts")

describe("dist/index.d.ts self-containment & parity", () => {
  test("contains zero relative or @open-bot/plugin-kit imports", () => {
    const dts = readFileSync(dtsPath, "utf8")
    expect(dts).not.toMatch(/from\s+["']\.\.?\//)
    expect(dts).not.toMatch(/from\s+["']@open-bot\/plugin-kit/)
  })

  test("package.json and Dockerfile inline package.json match SERVER_FRAMEWORK_VERSION and enforce exports", () => {
    const pkg = JSON.parse(
      readFileSync(join(pkgRoot, "package.json"), "utf8"),
    ) as { version: string }
    expect(pkg.version).toBe(SERVER_FRAMEWORK_VERSION)
    const dockerfile = readFileSync(
      join(repoRoot, "images/opencode/Dockerfile"),
      "utf8",
    )
    const m = dockerfile.match(
      /printf '(\{"name":"@open-bot\/plugin-server"[^']+\})\\n'/,
    )
    expect(m?.[1]).toBeDefined()
    const inlinePkg = JSON.parse(m?.[1] ?? "{}") as {
      version?: string
      exports?: Record<string, unknown>
    }
    expect(inlinePkg.version).toBe(SERVER_FRAMEWORK_VERSION)
    expect(inlinePkg.exports?.["."]).toEqual({
      types: "./index.d.ts",
      default: "./index.js",
    })
  })

  test("tsc --noEmit accepts bidirectional assignability between src/index and dist/index", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-dts-parity-"))
    try {
      const probePath = join(dir, "probe.ts")
      const tsconfigPath = join(dir, "tsconfig.json")
      const srcIdx = join(pkgRoot, "src/index.ts")
      const distIdx = join(pkgRoot, "dist/index.d.ts")
      writeFileSync(
        probePath,
        [
          `import type * as Src from ${JSON.stringify(srcIdx.replace(/\.ts$/, ""))};`,
          `import type * as Dist from ${JSON.stringify(distIdx.replace(/\.d\.ts$/, ""))};`,
          `declare const s: typeof Src;`,
          `declare const d: typeof Dist;`,
          `const _a: typeof Dist = s;`,
          `const _b: typeof Src = d;`,
          `export { _a, _b };`,
        ].join("\n"),
      )
      writeFileSync(
        tsconfigPath,
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            noUncheckedIndexedAccess: true,
            skipLibCheck: true,
            noEmit: true,
            typeRoots: [join(repoRoot, "node_modules/@types")],
            types: ["bun"],
          },
          files: [probePath],
        }),
      )
      const tscBin = join(repoRoot, "node_modules/.bin/tsc")
      const res = Bun.spawnSync([tscBin, "--noEmit", "-p", tsconfigPath], {
        cwd: pkgRoot,
      })
      if (res.exitCode !== 0) {
        throw new Error(
          `dist/index.d.ts parity failed:\n${res.stdout.toString()}\n${res.stderr.toString()}`,
        )
      }
      expect(res.exitCode).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
