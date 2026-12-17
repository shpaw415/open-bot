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
