import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const revision = "a".repeat(64)
const approved = { approved: true, revision }

function run(cmd: string, args: string[], reply: unknown = approved) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "plugin fixture-")))
  try {
    const log = join(dir, "calls")
    writeFileSync(log, "")
    for (const [name, body] of Object.entries({
      curl: `printf '%s\\n' "$REPLY"`,
      bun: "exit 17",
    })) {
      writeFileSync(join(dir, name), `#!/bin/sh\njq -cn --args '$ARGS.positional' -- ${name} "$@" >> "$LOG"\n${body}\n`, { mode: 0o755 })
    }
    const result = Bun.spawnSync(["sh", join(import.meta.dir, "ob-plugin.sh"), cmd, ".", ...args], {
      cwd: dir,
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        HOME: dir,
        OPEN_BOT_LLM_TOKEN: "fixture",
        OPEN_BOT_CONTROL_URL: "http://fixture",
        REPLY: JSON.stringify(reply),
        LOG: log,
      },
    })
    const calls: string[][] = readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
    return { dir, calls, code: result.exitCode }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

for (const cmd of ["dev", "test"]) {
  test(`${cmd} fails before Bun on denied or malformed approval`, () => {
    for (const reply of [{ approved: false, revision }, { approved: true, revision: "bad" }]) {
      const { code, calls } = run(cmd, [], reply)
      expect(code).toBe(1)
      expect(calls.map(call => call[0])).toEqual(["curl"])
    }
  })

  test(`${cmd} checks the exact directory then passes frozen argv and propagates exit status`, () => {
    for (const args of cmd === "dev" ? [[], ["--port", "8123"], ["--theme"], ["--theme", "--port", "8123"]] : [[]]) {
      const { dir, calls, code } = run(cmd, args)
      expect(code).toBe(17)
      expect(calls).toHaveLength(2)
      const check = calls[0]!
      expect(check.at(-1)).toBe("http://fixture/api/plugins/council")
      expect(JSON.parse(check[check.indexOf("-d") + 1]!)).toEqual({ action: "check", path: dir, ...(cmd === "test" ? {purpose:"author"} : {}) })
      const flags = cmd === "test" ? ["--install=disable","--no-env-file","--config=/opt/open-bot/empty-bunfig.toml","--tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json"] : []
      expect(calls[1]).toEqual(["bun", ...flags, "/opt/open-bot/plugin-dev.js", cmd, dir, ...args, "--frozen", "--revision", revision])
    }
  })
}

test("rejects hot reload, invalid ports and test options before dispatch", () => {
  for (const args of [["--hot"], ["--theme", "--hot"], ["--theme", "--theme"], ["--port"], ["--port", "0"], ["--port", "65536"], ["--port", "1x"]]) {
    expect(run("dev", args)).toMatchObject({ code: 2, calls: [] })
  }
  expect(run("test", ["--theme"])).toMatchObject({ code: 2, calls: [] })
  expect(run("test", ["--port", "8123"])).toMatchObject({ code: 2, calls: [] })
})
