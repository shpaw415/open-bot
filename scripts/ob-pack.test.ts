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

// A control plane for `ob-pack update` that answers each call in turn: the
// catalog read, then the preview (or a refusal when `refuse` exists), then an
// apply. Every call's arguments and body are kept, numbered.
function updatePlane() {
  const dir = mkdtempSync(join(tmpdir(), "ob-pack-update-"))
  const bin = join(dir, "bin")
  Bun.spawnSync(["mkdir", "-p", bin])
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
n=$(( $(cat "${dir}/count" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "${dir}/count"
printf '%s\\n' "$@" > "${dir}/args.$n"
: > "${dir}/body.$n"
for arg in "$@"; do
  [ "$arg" = "@-" ] && cat > "${dir}/body.$n"
done
if [ "$n" = 2 ] && [ -e "${dir}/refuse" ]; then
  printf '%s\\n' '{"error":"Preview the change and confirm the exact operation with ob-ask","code":"team_pack"}'
  exit 22
fi
if [ "$n" = 2 ] && [ -e "${dir}/apply" ]; then
  printf '%s\\n' '{"changed":"p1","version":12,"users":[]}'
  exit 0
fi
case "$n" in
  1) printf '%s\\n' '{"version":11,"admin":true,"packs":[{"id":"p1","name":"Ops"}]}' ;;
  2) printf '%s\\n' '{"context":"Team Packs update · Ops · weather: 1.0.0 → 2.0.0 · publish · 9f","update":{"plugin":"weather","from":"1.0.0","to":"2.0.0","publish":true},"targets":["*"],"members":null,"version":11}' ;;
  *) printf '%s\\n' '{"changed":"p1","version":12,"users":[]}' ;;
esac
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
  const read = (name: string) => {
    try {
      return readFileSync(join(dir, name), "utf8")
    } catch {
      return null
    }
  }
  return {
    bin,
    get calls() {
      return Number(read("count") ?? "0")
    },
    args: (n: number) => (read(`args.${n}`) ?? "").trim().split("\n"),
    body: (n: number) => {
      const text = read(`body.${n}`)
      return text ? JSON.parse(text) : null
    },
    reset: () => {
      for (const name of [
        "count",
        "refuse",
        "apply",
        "args.1",
        "args.2",
        "args.3",
        "body.1",
        "body.2",
        "body.3",
      ])
        rmSync(join(dir, name), { force: true })
    },
    refuse: () => writeFileSync(join(dir, "refuse"), "1"),
    apply: () => writeFileSync(join(dir, "apply"), "1"),
    done: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test("ob-pack update previews by default with the catalog's own version, and applies only with an approval", () => {
  const fx = updatePlane()
  try {
    // Preview: the catalog is read for its version, then the move is asked
    // about and nothing is written.
    const preview = runPack(["update", "p1", "weather"], fx.bin)
    expect(preview.code, preview.stderr).toBe(0)
    expect(fx.calls).toBe(2)
    expect(fx.args(1).at(-1)).toBe("http://127.0.0.1:9/api/team-packs")
    expect(fx.body(1)).toBeNull()
    expect(fx.args(2)).toEqual(
      expect.arrayContaining(["--data-binary", "@-"]),
    )
    expect(fx.args(2).at(-1)).toBe("http://127.0.0.1:9/api/team-packs")
    expect(fx.body(2)).toEqual({
      op: "update",
      id: "p1",
      plugin: "weather",
      target: "latest",
      publish: true,
      version: 11,
      preview: true,
    })
    expect(JSON.parse(preview.stdout)).toMatchObject({
      context:
        "Team Packs update · Ops · weather: 1.0.0 → 2.0.0 · publish · 9f",
      update: { plugin: "weather", from: "1.0.0", to: "2.0.0", publish: true },
    })
    expect(preview.stderr).toContain("nothing was changed")
    expect(preview.stderr).toContain("ob-ask confirm --session SESSION")
    expect(preview.stderr).toContain(
      "ob-pack update p1 weather --to latest QUESTION_ID",
    )

    // The options ride the request and the ready-to-run command.
    fx.reset()
    const options = runPack(
      [
        "update",
        "p1",
        "weather",
        "--to",
        "1.1.0",
        "--draft-only",
        "--trial",
        "g1",
      ],
      fx.bin,
    )
    expect(options.code, options.stderr).toBe(0)
    expect(fx.body(2)).toEqual({
      op: "update",
      id: "p1",
      plugin: "weather",
      target: "1.1.0",
      publish: false,
      trial: "g1",
      version: 11,
      preview: true,
    })
    expect(options.stderr).toContain(
      "ob-pack update p1 weather --to 1.1.0 --draft-only --trial g1 QUESTION_ID",
    )

    // Apply: the version is read again, and the approval replaces the preview.
    fx.reset()
    fx.apply()
    const applied = runPack(["update", "p1", "weather", "q-123"], fx.bin)
    expect(applied.code, applied.stderr).toBe(0)
    expect(fx.body(2)).toEqual({
      op: "update",
      id: "p1",
      plugin: "weather",
      target: "latest",
      publish: true,
      version: 11,
      approval: "q-123",
    })
    expect(JSON.parse(applied.stdout)).toEqual({
      changed: "p1",
      version: 12,
      users: [],
    })
    expect(applied.stderr).not.toContain("ob-ask confirm")

    // A refusal is printed as the control plane wrote it, and nothing else
    // is claimed — for a preview as for an apply.
    for (const args of [
      ["update", "p1", "weather"],
      ["update", "p1", "weather", "nope"],
    ]) {
      fx.reset()
      fx.refuse()
      const refused = runPack(args, fx.bin)
      expect(refused.code, args.join(" ")).toBe(1)
      expect(JSON.parse(refused.stdout)).toEqual({
        error: "Preview the change and confirm the exact operation with ob-ask",
        code: "team_pack",
      })
      expect(refused.stderr).not.toContain("ob-ask confirm")
    }

    // Usage errors call nothing.
    for (const args of [
      ["update"],
      ["update", "p1"],
      ["update", "p1", "weather", "--to"],
      ["update", "p1", "weather", "--to", ""],
      ["update", "p1", "weather", "--nope"],
      ["update", "p1", "weather", "q-1", "q-2"],
    ]) {
      fx.reset()
      const usage = runPack(args, fx.bin)
      expect(usage.code, args.join(" ")).toBe(2)
      expect(fx.calls, args.join(" ")).toBe(0)
    }
  } finally {
    fx.done()
  }
})
