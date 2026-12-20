import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const script = join(import.meta.dir, "ob-pack.sh")

function setupFakeCurl() {
  const dir = mkdtempSync(join(tmpdir(), "ob-pack-test-"))
  const bin = join(dir, "bin")
  const log = join(dir, "curl.log")
  const body = join(dir, "curl.body")
  Bun.spawnSync(["mkdir", "-p", bin])
  const curlPath = join(bin, "curl")
  writeFileSync(
    curlPath,
    `#!/usr/bin/env bash
printf '%s\n' "$@" > "${log}"
cat > "${body}"
printf '{"context":"ok","version":11}\n'
`,
  )
  chmodSync(curlPath, 0o755)
  return { dir, bin, log, body }
}

function runPack(args: string[], bin: string, stdin?: string) {
  const proc = Bun.spawnSync(["bash", script, ...args], {
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      OPEN_BOT_LLM_TOKEN: "tok",
      OPEN_BOT_CONTROL_URL: "http://127.0.0.1:9",
    },
    stdin: stdin === undefined ? undefined : new TextEncoder().encode(stdin),
  })
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  }
}

test("#388 ob-pack preview/apply rejects missing version before calling curl (stdin and --file)", () => {
  const fx = setupFakeCurl()
  try {
    const file = join(fx.dir, "op.json")
    writeFileSync(file, JSON.stringify({ op: "snapshot", id: "p1", source: "demo" }))

    const viaStdin = runPack(
      ["preview", "-"],
      fx.bin,
      JSON.stringify({ op: "snapshot", id: "p1", source: "demo" }),
    )
    expect(viaStdin.code).toBe(2)
    expect(viaStdin.stderr).toContain('"version"')
    expect(Bun.file(fx.log).size).toBe(0)

    const viaFileFlag = runPack(["preview", "--file", file], fx.bin)
    expect(viaFileFlag.code).toBe(2)
    expect(viaFileFlag.stderr).toContain('"version"')
    expect(Bun.file(fx.log).size).toBe(0)

    const invalidJson = runPack(["apply", "-"], fx.bin, "{bad")
    expect(invalidJson.code).toBe(2)
    expect(invalidJson.stderr).toContain("invalid JSON")

    // With version present, payload is forwarded with preview:true.
    const validFile = join(fx.dir, "valid.json")
    writeFileSync(
      validFile,
      JSON.stringify({ op: "snapshot", id: "p1", source: "demo", version: 11 }),
    )
    const ok = runPack(["preview", "--file", validFile], fx.bin)
    expect(ok.code, ok.stderr).toBe(0)
    expect(JSON.parse(readFileSync(fx.body, "utf8"))).toEqual({
      op: "snapshot",
      id: "p1",
      source: "demo",
      version: 11,
      preview: true,
    })
  } finally {
    rmSync(fx.dir, { recursive: true, force: true })
  }
})

test("ob-pack releases reads a pack's release listing with the pack ID encoded in the query", () => {
  const fx = setupFakeCurl()
  try {
    // The fake curl answers the preview body; the listing's shape is the
    // server's. What reaches curl is the contract: a GET on the pack's
    // releases, the ID as one encoded query value, no JSON content type.
    writeFileSync(
      join(fx.bin, "curl"),
      `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${fx.log}"
printf '%s\\n' '{"id":"pack 1","plugins":[{"id":"weather","current":"1.0.0","latest":"2.0.0","releases":[{"version":"2.0.0","createdAt":2,"eligible":true},{"version":"1.0.0","createdAt":1,"eligible":true}]},{"id":"frozen","current":"3.0.0","frozen":true},{"id":"rain","current":"1.0.0","error":"marketplace unreachable"}]}'
`,
    )
    // As `info` and `export`: a missing pack ID is refused before any call.
    const missing = runPack(["releases"], fx.bin)
    expect(missing.code).not.toBe(0)
    expect(missing.stderr).toContain("pack ID")
    expect(Bun.file(fx.log).size).toBe(0)

    const ok = runPack(["releases", "pack 1"], fx.bin)
    expect(ok.code, ok.stderr).toBe(0)
    expect(readFileSync(fx.log, "utf8").trim().split("\n")).toEqual([
      "--max-time",
      "90",
      "--fail-with-body",
      "-sS",
      "-H",
      "Authorization: Bearer tok",
      "http://127.0.0.1:9/api/team-packs?releases=pack%201",
    ])
    expect(JSON.parse(ok.stdout)).toEqual({
      id: "pack 1",
      plugins: [
        {
          id: "weather",
          current: "1.0.0",
          latest: "2.0.0",
          error: null,
          frozen: null,
          releases: [
            { version: "2.0.0", eligible: true },
            { version: "1.0.0", eligible: true },
          ],
        },
        {
          id: "frozen",
          current: "3.0.0",
          latest: null,
          error: null,
          frozen: true,
          releases: [],
        },
        {
          id: "rain",
          current: "1.0.0",
          latest: null,
          error: "marketplace unreachable",
          frozen: null,
          releases: [],
        },
      ],
    })
  } finally {
    rmSync(fx.dir, { recursive: true, force: true })
  }
})
