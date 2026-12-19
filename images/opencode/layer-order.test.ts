import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

// As the shell reads it: line continuations joined.
const joined = readFileSync(
  join(import.meta.dir, "Dockerfile"),
  "utf8",
).replace(/\\\n\s*/g, " ")
const lines = joined
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith("#"))
const first = (text: string) => lines.findIndex((line) => line.includes(text))
const last = (predicate: (line: string) => boolean) =>
  lines.findLastIndex(predicate)

// Most commits change a seed skill, an ob-*.sh script, nav/ or cli-bridge/,
// all copied near the end of this Dockerfile. What sits below those copies
// re-runs each time, so only small steps may.
describe("desktop image layer order", () => {
  test("the /usr/local snapshot is taken once, with the downloads", () => {
    const copies = lines.filter((line) =>
      line.includes("cp -a /usr/local /opt/image-usr-local"),
    )
    expect(copies).toHaveLength(1)
    expect(first("cp -a /usr/local /opt/image-usr-local")).toBeGreaterThan(
      last((line) => line.includes("/tmp/agy-install.sh")),
    )
    expect(first("cp -a /usr/local /opt/image-usr-local")).toBeLessThan(
      first("COPY images/opencode/gpio-3d"),
    )
  })

  test("the snapshot is synced, not rewritten, after the last CLI copy", () => {
    const sync = first("rsync -aHAX --delete /usr/local/ /opt/image-usr-local/")
    expect(sync).toBeGreaterThan(-1)
    const lastCopyInto = (file: string) =>
      last(
        (line) =>
          line.startsWith("COPY ") && line.includes(`/usr/local/bin/${file}`),
      )
    expect(sync).toBeGreaterThan(lastCopyInto("ob-tab-sweep"))
    expect(sync).toBeGreaterThan(lastCopyInto("agy"))
  })

  test("the pinned npm installs sit with the downloads, not behind the copies", () => {
    const typescript = first("typescript@5.9.2 @types/bun@1.4.5")
    const viking = first("@openviking/opencode-plugin@")
    expect(typescript).toBeGreaterThan(-1)
    expect(viking).toBeGreaterThan(-1)
    for (const install of [typescript, viking]) {
      expect(install).toBeLessThan(first("COPY images/opencode/gpio-3d"))
      expect(install).toBeGreaterThan(first("node-v26.10.0-linux"))
    }
  })
})
