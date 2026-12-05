import { expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

async function fixture(body: string, args = ["ses_fixture"]) {
  const home = mkdtempSync(join(tmpdir(), "screen-ensure-"))
  try {
    mkdirSync(join(home, "bin"))
    for (const [name, source] of Object.entries({
      curl: body,
      sleep: "exit 0",
    })) {
      const file = join(home, "bin", name)
      writeFileSync(file, `#!/bin/sh\n${source}\n`)
      chmodSync(file, 0o755)
    }
    const proc = Bun.spawn(
      [
        "sh",
        join(import.meta.dir, "../images/opencode/screen-ensure.sh"),
        ...args,
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          OPEN_BOT_LLM_TOKEN: "synthetic-token",
          PATH: `${join(home, "bin")}:${process.env.PATH}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    const calls = await Bun.file(join(home, "calls"))
      .text()
      .catch(() => "")
    return { code, stdout, stderr, calls }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test("screen recovery makes one authoritative POST and polls GET until ready", async () => {
  const result = await fixture(`printf '%s\\n' "$*" >> "$HOME/calls"
if [ ! -f "$HOME/posted" ]; then touch "$HOME/posted"; printf '{"state":"allocating"}'; else printf '{"state":"ready"}'; fi`)
  expect(result.code).toBe(0)
  expect(result.calls.match(/-X POST/g)).toHaveLength(1)
  expect(result.calls.match(/-X GET/g)).toHaveLength(1)
  expect(result.calls).toContain("/api/threads/ses_fixture/screen")
  expect(result.stdout).toBe("")
})

test("capacity is actionable and a lost allocation receipt is not blindly replayed", async () => {
  const capacity = await fixture(
    `printf '%s\\n' "$*" >> "$HOME/calls"; printf '{"state":"capacity","message":"all screens are occupied"}'`,
  )
  expect(capacity.code).toBe(1)
  expect(capacity.stderr).toContain("all screens are occupied")
  expect(capacity.stderr).toContain("ob-thread screen ses_fixture")
  const lost = await fixture(`printf '%s\\n' "$*" >> "$HOME/calls"; exit 52`)
  expect(lost.code).toBe(1)
  expect(lost.stderr).toContain("unverified")
  expect(lost.calls.match(/-X POST/g)).toHaveLength(1)
  expect(lost.stderr).not.toContain("synthetic-token")
})
