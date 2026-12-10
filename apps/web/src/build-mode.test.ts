import { describe, expect, test } from "bun:test"

/**
 * The dashboard bundle is built by Bun's bundler, which leaves
 * `process.env.NODE_ENV` alone unless told otherwise — and React then
 * resolves to its development build in production: every effect ran
 * twice under StrictMode (two of every request on first load), with the
 * slower development runtime on top.
 */
const { scripts } = (await Bun.file(
  `${import.meta.dir}/../package.json`,
).json()) as {
  scripts: Record<string, string>
}

describe("dashboard build", () => {
  test("builds for production (NODE_ENV=production)", () => {
    expect(scripts.build).toContain("--production")
  })

  test("the vite dev server keeps the development runtime", () => {
    expect(scripts.dev).not.toContain("--production")
  })
})
