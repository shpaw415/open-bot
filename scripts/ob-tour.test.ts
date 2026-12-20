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
for arg in "$@"; do if [ "$arg" = "@-" ]; then cat > "$CURL_ARGS.body"; fi; done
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

test("ob-tour validate --plugin DIR sends the plugin's id and app tabs; a bare validate sends none (#406)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-tour-plugin-"))
  try {
    fakeCurl(home, JSON.stringify({ id: "inventory" }))
    const plugin = join(home, "stock")
    mkdirSync(plugin)
    writeFileSync(
      join(plugin, "open-bot.plugin.json"),
      JSON.stringify({
        id: "stock-dashboard",
        dashboard: {
          tabs: [
            { id: "stock", kind: "app" },
            { id: "notes", kind: "page" },
            { id: "history", kind: "app" },
          ],
        },
      }),
    )
    const file = join(home, "tour.json")
    writeFileSync(file, JSON.stringify({ id: "inventory", steps: [] }))
    const payload = () => Bun.file(join(home, "curl.args.body")).json()

    const plain = await run(home, ["validate", file])
    expect(plain.code).toBe(0)
    expect(await payload()).toEqual({
      op: "validate",
      tour: { id: "inventory", steps: [] },
    })

    const scoped = await run(home, ["validate", file, "--plugin", `${plugin}/`])
    expect(scoped.code).toBe(0)
    expect(await payload()).toEqual({
      op: "validate",
      tour: { id: "inventory", steps: [] },
      plugin: { id: "stock-dashboard", tabs: ["stock", "history"] },
    })

    // Nothing reaches the control plane for a directory that is no plugin,
    // an unreadable tour file, or arguments the command does not take.
    await Bun.write(join(home, "curl.args"), "untouched")
    const noManifest = await run(home, ["validate", file, "--plugin", home])
    expect(noManifest.code).toBe(2)
    expect(noManifest.stderr).toContain("no valid open-bot.plugin.json")
    const badFile = join(home, "broken.json")
    writeFileSync(badFile, "{not json")
    expect(
      (await run(home, ["validate", badFile, "--plugin", plugin])).code,
    ).not.toBe(0)
    for (const bad of [
      ["validate", file, "--plugin"],
      ["validate", file, "--plug", plugin],
      ["create", file, "--plugin", plugin],
    ])
      expect((await run(home, bad)).code).toBe(2)
    expect(await Bun.file(join(home, "curl.args")).text()).toBe("untouched")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
