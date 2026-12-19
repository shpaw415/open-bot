import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  parseComposeHash,
  parseUpdateArgs,
  recreateDecision,
  resolveHealthTarget,
} from "./update.ts"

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

describe("control plane recreate decision", () => {
  const fresh = {
    running: true,
    sameImage: true,
    configHash: "abc123",
    containerHash: "abc123",
  }

  test("keeps a running container that a recreate would reproduce exactly", () => {
    expect(recreateDecision(fresh, false)).toBe("keep")
  })

  test("recreates when the image changed or cannot be read", () => {
    expect(recreateDecision({ ...fresh, sameImage: false }, false)).toBe(
      "recreate",
    )
    expect(recreateDecision({ ...fresh, sameImage: null }, false)).toBe(
      "recreate",
    )
  })

  test("recreates when the compose configuration changed or is unknown", () => {
    expect(recreateDecision({ ...fresh, configHash: "other" }, false)).toBe(
      "recreate",
    )
    expect(recreateDecision({ ...fresh, configHash: null }, false)).toBe(
      "recreate",
    )
    expect(recreateDecision({ ...fresh, containerHash: null }, false)).toBe(
      "recreate",
    )
  })

  test("recreates a container that is not running", () => {
    expect(recreateDecision({ ...fresh, running: false }, false)).toBe(
      "recreate",
    )
  })

  test("--force recreates regardless", () => {
    expect(recreateDecision(fresh, true)).toBe("recreate")
  })

  test("reads the service hash from what compose prints", () => {
    expect(parseComposeHash("open-bot f9ca7b\n", "open-bot")).toBe("f9ca7b")
    expect(parseComposeHash("other abc\nopen-bot f9ca7b\n", "open-bot")).toBe(
      "f9ca7b",
    )
    expect(parseComposeHash("", "open-bot")).toBeNull()
    expect(parseComposeHash("open-bot\n", "open-bot")).toBeNull()
    expect(parseComposeHash("other abc\n", "open-bot")).toBeNull()
  })
})
