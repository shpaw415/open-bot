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

const script = join(import.meta.dir, "ob-tour.sh")

function fakeCurl(home: string, body: string) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(home, "reply"), body)
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
cat "$REPLY"
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

async function run(home: string, args: string[]) {
  const proc = Bun.spawn(["bash", script, ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      OPEN_BOT_LLM_TOKEN: "test",
      PATH: `${join(home, "bin")}:${process.env.PATH ?? ""}`,
      CURL_ARGS: join(home, "curl.args"),
      REPLY: join(home, "reply"),
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

test("ob-tour joins multi-word search queries and validates draft/offer arguments", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-tour-"))
  try {
    fakeCurl(
      home,
      JSON.stringify({
        tours: [
          {
            id: "openbot.automation",
            title: "Weekly reminder",
            group: "work",
            steps: [],
          },
        ],
        targets: [
          { id: "job.cron", page: "/automations?job=new", target: "job.cron" },
        ],
      }),
    )

    const search = await run(home, ["targets", "search", "weekly", "reminder"])
    expect(search.code).toBe(0)
    const args = (await Bun.file(join(home, "curl.args")).text()).split("\n")
    expect(args).toContain("ui=search")
    expect(args).toContain("q=weekly reminder")

    const lessonSearch = await run(home, ["search", "weekly", "reminder"])
    expect(lessonSearch.code).toBe(0)
    expect(JSON.parse(lessonSearch.stdout).id).toBe("openbot.automation")

    const offer = await run(home, ["offer", "openbot.automation", "--continue"])
    expect(offer.code).toBe(0)
    expect(offer.stdout.trim()).toBe("[[ob-tour:openbot.automation:continue]]")

    const badOffer = await run(home, ["offer", "openbot.automation", "--cont"])
    expect(badOffer.code).toBe(2)

    const emptyDraft = await run(home, ["draft"])
    expect(emptyDraft.code).toBe(2)
    expect(emptyDraft.stderr).toContain("at least one target ID")

    const help = await run(home, ["--help"])
    expect(help.code).toBe(0)
    expect(help.stderr).toContain("ob-tour list")

    // Whitespace-only queries, empty draft targets, and invalid offer args are refused.
    for (const bad of [
      ["targets", "search", "   "],
      ["targets", "search", "", ""],
      ["search", "   "],
      ["draft", ""],
      ["draft", "job.new", "   "],
      ["offer", "library", "--continue"],
      ["offer", "openbot.automation", ""],
    ]) {
      expect((await run(home, bad)).code).toBe(2)
    }

    // Inherited IFS never corrupts multi-word query joining.
    const ifsProc = Bun.spawn(["bash", script, "targets", "search", "weekly", "reminder"], {
      cwd: home,
      env: {
        ...process.env,
        HOME: home,
        OPEN_BOT_LLM_TOKEN: "test",
        PATH: `${join(home, "bin")}:${process.env.PATH ?? ""}`,
        CURL_ARGS: join(home, "curl.args"),
        REPLY: join(home, "reply"),
        IFS: ",",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(await ifsProc.exited).toBe(0)
    expect((await Bun.file(join(home, "curl.args")).text()).split("\n")).toContain("q=weekly reminder")

    // Unknown tour prints a clear diagnostic on stderr.
    const missing = await run(home, ["offer", "openbot.missing"])
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain("unknown or unavailable tour: openbot.missing")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
