import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { parseUpdateArgs, resolveHealthTarget } from "./update.ts"

describe("cross-platform updater", () => {
  test("parses --pull-viking, --force, --dev, --help, and unknown flags", () => {
    expect(parseUpdateArgs([])).toEqual({
      pullViking: false,
      force: false,
      dev: false,
      help: false,
      unknown: [],
    })
    expect(parseUpdateArgs(["--pull-viking", "--force", "--dev"])).toEqual({
      pullViking: true,
      force: true,
      dev: true,
      help: false,
      unknown: [],
    })
    expect(parseUpdateArgs(["-h", "--wat"])).toEqual({
      pullViking: false,
      force: false,
      dev: false,
      help: true,
      unknown: ["--wat"],
    })
  })

  test("resolves health URL and display URL safely across 127.0.0.1, 0.0.0.0, and HTTPS", () => {
    expect(resolveHealthTarget("")).toEqual({
      publishHost: "127.0.0.1",
      publishPort: 8787,
      healthUrl: "http://127.0.0.1:8787/api/health",
      displayUrl: "http://127.0.0.1:8787",
    })
    expect(
      resolveHealthTarget(
        "PUBLISH_HOST=0.0.0.0\nPUBLISH_PORT=9000\nOPEN_BOT_PUBLIC_URL=https://bot.example.com\n",
      ),
    ).toEqual({
      publishHost: "0.0.0.0",
      publishPort: 9000,
      healthUrl: "http://127.0.0.1:9000/api/health",
      displayUrl: "https://bot.example.com",
    })
  })

  test("package.json update scripts invoke cross-platform update.ts", () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dir, "../package.json"), "utf8"),
    )
    expect(pkg.scripts.update).toBe("bun scripts/update.ts")
    expect(pkg.scripts["update:dev"]).toBe("bun scripts/update.ts --dev")
  })
})
