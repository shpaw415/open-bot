import { expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("real ob-page shell preserves empty, spaced, Unicode and dash-prefixed argv (#176)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-page-argv-"))
  try {
    for (const part of ["cdp", "vnc"])
      mkdirSync(join(dir, ".open-bot", part), { recursive: true })
    writeFileSync(join(dir, ".open-bot/cdp/fixture"), "9224")
    writeFileSync(join(dir, ".open-bot/vnc/fixture"), "computer::5902")
    writeFileSync(
      join(dir, "sink.ts"),
      "console.log(JSON.stringify(process.argv.slice(2)))",
    )
    writeFileSync(
      join(dir, "bun"),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, "sink.ts"))} "$@"\n`,
    )
    chmodSync(join(dir, "bun"), 0o755)
    const wrapper = readFileSync(
      join(import.meta.dir, "ob-page.sh"),
      "utf8",
    ).replaceAll("/home/agent", dir).replace(". /opt/open-bot/screen-guard.sh", "true")
    for (const text of ["", "  ", "é🙂", "--literal"]) {
      const proc = Bun.spawn(
        [
          "sh",
          "-c",
          wrapper,
          "ob-page",
          "--session",
          "fixture",
          "type",
          "n3",
          text,
        ],
        {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const out = await new Response(proc.stdout).text()
      expect(await proc.exited).toBe(0)
      expect(JSON.parse(out)).toEqual([
        "/opt/open-bot/nav/page.ts",
        "9224",
        "fixture",
        "type",
        "n3",
        text,
      ])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
