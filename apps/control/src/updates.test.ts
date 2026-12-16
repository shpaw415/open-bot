import { expect, test } from "bun:test"
import { stableRelease } from "./updates"

const digest = "f".repeat(64)
const metadata = {
  tag_name: "v1.10.0",
  draft: false,
  prerelease: false,
  assets: [{ name: "open-bot.tar.gz", digest: `sha256:${digest}` }],
}
test("only newer stable releases are offered, using numeric ordering", () => {
  expect(stableRelease(metadata, "1.9.9")).toEqual({
    latest: "1.10.0",
    available: true,
    digest,
  })
  for (const installed of ["1.10.0", "2.0.0"])
    expect(stableRelease(metadata, installed).available).toBe(false)
})
test("reject ambiguous installation targets and withhold unusable digests", () => {
  for (const changes of [
    { draft: true },
    { prerelease: true },
    { tag_name: "v2.0.0-beta" },
    { tag_name: "latest" },
    { tag_name: "v1.2.3/other" },
  ])
    expect(() => stableRelease({ ...metadata, ...changes })).toThrow()
  for (const assets of [
    [],
    [{ name: "other", digest: `sha256:${digest}` }],
    [{ name: "open-bot.tar.gz", digest: "sha256:bad" }],
  ])
    expect(stableRelease({ ...metadata, assets }).digest).toBe("")
})
