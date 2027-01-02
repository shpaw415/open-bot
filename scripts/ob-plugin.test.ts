import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const script = join(import.meta.dir, "ob-plugin.sh")

function fakeCurl(home: string, response: string, fail = false) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
prev=""
for arg in "$@"; do
  if [ "$prev" = "-d" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
  prev="$arg"
done
${fail ? "exit 7" : `printf '%s\\n' '${response.replace(/'/g, `'\\''`)}'`}
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
  return bin
}

async function run(
  home: string,
  args: string[],
  bin?: string,
  extra: Record<string, string> = {},
) {
  let executable = script
  if (args[0] === "new" && args.length === 2) {
    executable = join(home, "ob-plugin.sh")
    writeFileSync(join(home, "empty.toml"), "")
    writeFileSync(
      executable,
      readFileSync(script, "utf8")
        .replaceAll(
          "/opt/open-bot/react-new.js",
          join(import.meta.dir, "../packages/plugin-build/src/new.ts"),
        )
        .replaceAll(
          "/opt/open-bot/empty-bunfig.toml",
          join(home, "empty.toml"),
        ),
    )
  }
  const proc = Bun.spawn(["sh", executable, ...args], {
    env: {
      ...process.env,
      OPEN_BOT_SESSION_ID: "",
      HOME: home,
      OPEN_BOT_LLM_TOKEN: "test",
      ...(bin ? { PATH: `${bin}:${process.env.PATH ?? ""}` } : {}),
      CURL_ARGS: join(home, "curl.args"),
      CURL_BODY: join(home, "curl.body"),
      ...extra,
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

test("settings distinguishes saved, missing and unknown secrets without printing values", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-settings-"))
  try {
    const inspect = async (savedSecretKeys?: string[]) => {
      const bin = fakeCurl(home, JSON.stringify({
        plugins: [{
          pluginId: "weather-pro",
          manifest: { configs: [
            { key: "token", type: "secret", def: "hidden-default" },
            { key: "legacy", secret: true },
            { key: "units", type: "string" },
          ] },
          settings: { units: "metric" },
          savedSecretKeys,
        }],
      }))
      const result = await run(home, ["settings", "weather-pro"], bin)
      expect(result.code, result.stderr).toBe(0)
      expect(result.stdout).not.toContain("hidden-default")
      const records = Bun.spawnSync(["jq", "-s", "."], { stdin: Buffer.from(result.stdout) })
      expect(records.exitCode).toBe(0)
      return JSON.parse(records.stdout.toString())
    }
    expect(await inspect(["token"])).toMatchObject([
      { key: "token", value: "(saved, hidden)" },
      { key: "legacy", value: null },
      { key: "units", value: "metric" },
    ])
    expect((await inspect())[0].value).toBe("(unknown, hidden)")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("services lists bindings without an approval or mutation command", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-services-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({ imports: [{ binding: "LEGACY" }] }),
    )
    const result = await run(home, ["services"], bin)
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).imports[0].binding).toBe("LEGACY")
    expect(readFileSync(join(home, "curl.args"), "utf8")).toContain(
      "/api/plugins/services",
    )
    expect((await run(home, ["services", "approve"], bin)).code).toBe(2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("dependency checks and explicit approval are scoped to the requested operation", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-dependency-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        locks: [
          {
            consumer: "invoice",
            provider: "ledger",
            status: "overridden",
            optional: false,
          },
        ],
        pinned: [],
      }),
    )
    expect((await run(home, ["doctor", "--dependencies"], bin)).code).toBe(1)
    expect((await run(home, ["dependents", "ledger"], bin)).stdout).toContain(
      "invoice",
    )
    expect(
      (
        await run(
          home,
          ["update", "ledger", "--version", "2.0.0", "--override"],
          bin,
        )
      ).code,
    ).toBe(2)
    const digest = "a".repeat(64)
    fakeCurl(
      home,
      JSON.stringify({
        error: "Review",
        code: "dependency_plan",
        dependencyPlan: { digest, conflicts: [{}] },
      }),
    )
    const preview = await run(
      home,
      ["update", "ledger", "--version", "2.0.0", "--preview"],
      bin,
    )
    expect(preview.code).toBe(0)
    expect(preview.stderr).toContain("--approve-plan " + digest + " --override")
    const body = () => JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))
    expect(body().preview).toBe(true)
    fakeCurl(
      home,
      JSON.stringify({ plugin: { pluginId: "ledger", version: "2.0.0" } }),
    )
    const approved = await run(
      home,
      ["update", "ledger", "2.0.0", "--approve-plan", digest, "--override"],
      bin,
    )
    expect(approved.code).toBe(0)
    expect(body()).toMatchObject({
      pluginId: "ledger",
      version: "2.0.0",
      dependencyDigest: digest,
      override: true,
    })
    await run(
      home,
      ["rollback", "ledger", "point", "--approve-plan", digest],
      bin,
    )
    expect(body()).toMatchObject({
      pluginId: "ledger",
      rollback: "point",
      dependencyDigest: digest,
      override: false,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("notify sends a numeric progress and keeps old free-form bodies", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-notify-"))
  try {
    const bin = fakeCurl(home, '{"ok":true}')
    const body = () => JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))
    const args = ["notify", "stock-dashboard", "Sync"]
    expect(
      (
        await run(
          home,
          [
            ...args,
            "--command",
            "inventory",
            "--tag",
            "sync",
            "--progress",
            "0",
            "First",
            "step",
          ],
          bin,
        )
      ).code,
    ).toBe(0)
    expect(body()).toEqual({
      pluginId: "stock-dashboard",
      title: "Sync",
      command: "inventory",
      tag: "sync",
      progress: 0,
      body: "First step",
    })
    expect((await run(home, [...args, "--progress", "101"], bin)).code).toBe(2)
    expect((await run(home, [...args, "All", "done"], bin)).code).toBe(0)
    expect(body()).toEqual({
      pluginId: "stock-dashboard",
      title: "Sync",
      body: "All done",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("shortcut overrides preview, commit and undo without replaying failed edits", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-names-"))
  try {
    const bin = fakeCurl(home, '{"conflicts":[],"names":[{"name":"notes"}]}')
    const list = await run(home, ["conflicts", "--all"], bin)
    expect(list.code).toBe(0)
    expect(JSON.parse(list.stdout)).toEqual([{ name: "notes" }])
    for (const action of ["preview", "set"]) {
      const response = await run(
        home,
        ["overrides", action, "key", "notes", "memo"],
        bin,
      )
      expect(response.code).toBe(0)
      expect(JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))).toEqual(
        { action, key: "key", expected: "notes", alias: "memo" },
      )
    }
    fakeCurl(home, '{"error":"Already in use"}')
    const undo = await run(home, ["overrides", "undo", "change"], bin)
    expect(undo.code).toBe(1)
    expect(undo.stderr).toContain("Already in use")
    expect(JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))).toEqual({
      action: "undo",
      undoId: "change",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function installCurl(
  home: string,
  mode: "complete" | "pending" | "lost" | "failed",
) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/curl.calls"
prev=""
body=""
url=""
for arg in "$@"; do
  if [ "$prev" = "-d" ]; then body="$arg"; fi
  prev="$arg"
  url="$arg"
done
case "$url" in
  */api/plugins/install)
    printf '%s' "$body" > "$CURL_BODY"
    op=$(printf '%s' "$body" | jq -r .operationId)
    printf '%s' "$op" > "$HOME/operation"
    ${mode === "lost" ? "exit 7" : `jq -n --arg id "$op" '{operation:{id:$id,state:"running",step:"writing_skill:demo"}}'`}
    ;;
  */api/projects)
    jq -n --arg path "$HOME/plugins-create/price-scout" '{projects:[{id:"p1",path:$path,name:"renamed"}]}'
    ;;
  */api/plugins/install-status/*)
    op=\${url##*/}
    ${
      mode === "pending"
        ? `jq -n --arg id "$op" '{operation:{id:$id,state:"running",step:"writing_skill:demo"}}'`
        : mode === "failed"
          ? `jq -n --arg id "$op" '{error:"copy failed",operation:{id:$id,state:"failed",step:"syncing_tools"}}'`
          : `jq -n --arg id "$op" '{plugin:{pluginId:"demo",version:"1.0.0",name:"Demo",source:"local",init:{ok:false},warnings:["skill sync note"]},operation:{id:$id,state:"completed",step:"recording_install"}}'`
    }
    ;;
esac
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
  return bin
}

test("install returns a final receipt and recovers a lost POST through reads only", async () => {
  for (const mode of ["complete", "lost"] as const) {
    const home = mkdtempSync(join(tmpdir(), "ob-plugin-receipt-"))
    try {
      const bin = installCurl(home, mode)
      const dir = doctorFixture(home)
      const result = await run(home, ["install", "--path", dir, "--yes"], bin)
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({
        pluginId: "demo",
        source: "local",
        setupOk: false,
        operation: { state: "completed" },
      })
      expect(result.stderr).toContain("install receipt")
      expect(result.stderr).toContain("ob-plugin: warning: skill sync note")
      const calls = readFileSync(join(home, "curl.calls"), "utf8")
        .trim()
        .split("\n")
      expect(calls.filter((line) => line.includes("-X POST"))).toHaveLength(1)
      expect(calls.some((line) => line.includes("install-status/"))).toBe(true)
      expect(result.stderr).toContain("verified in the project list")
      expect(
        JSON.parse(readFileSync(join(home, "curl.body"), "utf8")),
      ).toMatchObject({ path: dir, confirm: true })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test("a slow install returns an actionable pending receipt instead of waiting for a tool timeout", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-pending-"))
  try {
    const bin = installCurl(home, "pending")
    const result = await run(home, ["install", "demo", "--yes"], bin)
    expect(result.code).toBe(2)
    const receipt = JSON.parse(result.stdout)
    expect(receipt.operation).toMatchObject({
      state: "running",
      step: "writing_skill:demo",
    })
    expect(result.stderr).toContain(
      `ob-plugin install-status ${receipt.operation.id}`,
    )
    const status = await run(
      home,
      ["install-status", receipt.operation.id],
      bin,
    )
    expect(status.code).toBe(2)
    expect(JSON.parse(status.stdout).operation.id).toBe(receipt.operation.id)
    expect(
      readFileSync(join(home, "curl.calls"), "utf8").match(/-X POST/g),
    ).toHaveLength(1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 20_000)

test("failed install status names the incomplete phase and exits nonzero", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-failed-"))
  try {
    const result = await run(
      home,
      ["install-status", "1234567890abcdef"],
      installCurl(home, "failed"),
    )
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout).operation).toMatchObject({
      state: "failed",
      step: "syncing_tools",
    })
    expect(result.stderr).toContain("copy failed")
    const installed = await run(
      home,
      ["install", "demo", "--yes"],
      join(home, "bin"),
    )
    expect(installed.code).toBe(1)
    expect(JSON.parse(installed.stdout).operation.step).toBe("syncing_tools")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin new writes a manifest and README and registers the project", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-new-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        project: { id: "p1", path: join(home, "plugins-create/price-scout") },
      }),
    )
    const result = await run(
      home,
      ["new", "price-scout", "--template", "plain"],
      bin,
    )
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("")
    const dir = join(home, "plugins-create/price-scout")
    const manifest = JSON.parse(
      readFileSync(join(dir, "open-bot.plugin.json"), "utf8"),
    )
    expect(manifest.id).toBe("price-scout")
    expect(manifest.skills[0].body).toBe(
      "# price-scout\n\nInstructions for the agent.\n",
    )
    expect(readFileSync(join(dir, "README.md"), "utf8")).toContain(
      "# price-scout",
    )
    expect(result.stdout).toContain(`scaffolded ${dir}`)
    expect(result.stdout).toContain("added to the project list (plugins)")
    const curlArgs = readFileSync(join(home, "curl.args"), "utf8")
    expect(curlArgs).toContain("POST")
    expect(curlArgs).toContain("/api/projects")
    expect(readFileSync(join(home, "curl.body"), "utf8")).toBe(
      `{"path":"${dir}","name":"price-scout"}`,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("creator capabilities link the exact new or existing checkout without blocking offline use", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-draft-"))
  try {
    const dir = join(home, "plugins-create/stock")
    const bin = fakeCurl(
      home,
      JSON.stringify({
        project: { id: "p", path: dir },
        projects: [{ id: "p", path: dir }],
      }),
    )
    const body = () => JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))
    const args = () => readFileSync(join(home, "curl.args"), "utf8")
    const created = await run(
      home,
      ["init", "stock", "--template", "plain"],
      bin,
      { OPEN_BOT_SESSION_ID: "ses_live" },
    )
    expect(created.code).toBe(0)
    expect(args()).toContain("/api/plugins/creator-capabilities")
    expect(body()).toEqual({ session: "ses_live", slug: "stock" })
    expect(
      (await run(home, ["project", dir, "--from", "ses_edit"], bin)).code,
    ).toBe(0)
    expect(body()).toEqual({ session: "ses_edit", slug: "stock" })
    const conflict = await run(
      home,
      ["project", dir, "--from", "ses_other"],
      bin,
      { OPEN_BOT_SESSION_ID: "ses_bound" },
    )
    expect(conflict.code).toBe(0)
    expect(conflict.stderr).toContain("conflicting chat sessions")
    expect(args()).not.toContain("creator-capabilities")
    const offline = await run(
      home,
      ["new", "offline", "--from", "ses_new", "--template", "plain"],
      fakeCurl(home, "", true),
    )
    expect(offline.code).toBe(0)
    expect(offline.stderr).toContain("Capabilities unavailable")
    expect(
      existsSync(join(home, "plugins-create/offline/open-bot.plugin.json")),
    ).toBe(true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin new keeps the scaffold when the project entry already exists", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-new-"))
  try {
    const bin = fakeCurl(
      home,
      '{"error":"a project with this name already exists"}',
    )
    const result = await run(
      home,
      ["new", "price-scout", "--template", "plain"],
      bin,
    )
    expect(result.code).toBe(0)
    expect(result.stderr).toContain("project entry not verified")
    expect(result.stderr).toContain("a project with this name already exists")
    expect(existsSync(join(home, "plugins-create/price-scout"))).toBe(true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin new keeps the scaffold when the control plane is unreachable", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-new-"))
  try {
    const bin = fakeCurl(home, "", true)
    const result = await run(
      home,
      ["new", "price-scout", "--template", "plain"],
      bin,
    )
    expect(result.code).toBe(0)
    expect(result.stderr).toContain("could not reach the control plane")
    expect(result.stderr).toContain(
      `ob-plugin project ${home}/plugins-create/price-scout`,
    )
    expect(existsSync(join(home, "plugins-create/price-scout"))).toBe(true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("plugin projects recover a lost response, retry missing paths and preserve name conflicts", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-project-"))
  const projects = [
    { id: "original", name: "photo-layers", path: "/elsewhere" },
  ]
  const calls: string[] = []
  let mode = "normal"
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/api/plugins/marketplace/author") return Response.json({})
      if (path === "/api/plugins/install")
        return Response.json({
          plugin: { pluginId: "manual", source: "local" },
        })
      if (path !== "/api/projects") return new Response(null, { status: 404 })
      calls.push(req.method)
      if (req.method === "GET") return Response.json({ projects })
      const body = (await req.json()) as { name: string; path: string }
      if (projects.some((p) => p.name === body.name))
        return Response.json(
          { error: "a project with this name already exists" },
          { status: 409 },
        )
      if (mode === "retry") {
        mode = "normal"
        return Response.json({ error: "upstream unavailable" }, { status: 503 })
      }
      const project = { ...body, id: String(projects.length) }
      projects.push(project)
      if (mode === "lost") return new Response("")
      return Response.json({ project })
    },
  })
  try {
    const cli = (...args: string[]) =>
      run(home, args, undefined, {
        OPEN_BOT_CONTROL_URL: server.url.origin,
      })
    const created = await cli("new", "photo-layers")
    expect(created.code).toBe(0)
    expect(created.stdout).toContain("added to the project list")
    expect(calls.splice(0)).toEqual(["POST", "GET", "POST"])
    expect(projects[0]?.path).toBe("/elsewhere")
    const dir = join(home, "plugins-create/photo-layers")
    expect(projects[1]).toMatchObject({
      name: "photo-layers (plugin)",
      path: dir,
    })

    const linked = projects[1]
    if (!linked) throw Error("Missing plugin project")
    linked.name = "Renamed"
    expect((await cli("project", dir)).code).toBe(0)
    expect(calls.splice(0)).toEqual(["GET"])
    expect(projects[1]?.name).toBe("Renamed")

    mode = "lost"
    const lost = await cli("init", "lost", "--template", "plain")
    expect(lost.stdout).toContain("verified in the project list")
    expect(calls.splice(0)).toEqual(["POST", "GET"])

    mode = "retry"
    const manual = doctorFixture(home)
    const manifest = join(manual, "open-bot.plugin.json")
    const before = readFileSync(manifest, "utf8")
    expect((await cli("project", manual)).code).toBe(0)
    expect(calls.splice(0)).toEqual(["GET", "POST", "GET", "POST"])
    expect(readFileSync(manifest, "utf8")).toBe(before)

    const folder = join(home, "plugins-create/manual")
    mkdirSync(folder)
    writeFileSync(join(folder, "open-bot.plugin.json"), '{"id":"manual"}')
    const preview = await cli("install", "--path", folder, "--preview")
    expect(preview.code).toBe(0)
    expect(calls).toEqual([])
    const installed = await cli("install", "--path", folder, "--yes")
    expect(installed.code).toBe(0)
    expect(JSON.parse(installed.stdout).pluginId).toBe("manual")
    expect(calls.splice(0)).toEqual(["GET", "POST"])
    expect(projects.at(-1)?.path).toBe(folder)

    projects.push(
      { id: "one", name: "busy", path: "/one" },
      { id: "two", name: "busy (plugin)", path: "/two" },
    )
    const busy = await cli("new", "busy")
    expect(busy.stderr).toContain("ob-project add --path")
    expect(calls.splice(0)).toEqual(["POST", "GET"])
  } finally {
    server.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin project fails closed for unverified or unrelated folders", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-project-"))
  try {
    const bin = fakeCurl(
      home,
      '{"projects":[],"project":{"id":"other","path":"/wrong"}}',
    )
    const dir = doctorFixture(home)
    const nested = join(dir, "nested")
    mkdirSync(nested)
    writeFileSync(join(nested, "open-bot.plugin.json"), "{}")
    expect((await run(home, ["project", nested], bin)).code).toBe(1)
    expect(existsSync(join(home, "curl.args"))).toBe(false)
    const failed = await run(home, ["project", dir], bin)
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain("project entry not verified")
    expect(failed.stdout).toBe("")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin new does not leave a directory when the name is rejected", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-new-"))
  try {
    const result = await run(home, ["new", "Bad_Name"])
    expect(result.code).toBe(2)
    expect(existsSync(join(home, "plugins-create"))).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

const doctorManifest = JSON.stringify({
  id: "price-scout",
  version: "0.1.0",
  repo: "shpaw415/price-scout",
  configs: [{ key: "region", type: "string" }],
})

// Succeeds only for the control-plane validate POST; raw.githubusercontent
// "404s" so doctor must fall back to gh/git for the repo and tag checks.
function flakyRawCurl(home: string, rawFails: boolean) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    *raw.githubusercontent.com*)
      ${rawFails ? "exit 7" : "exit 0"} ;;
  esac
done
printf '%s\\n' '{"ok":true}'
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

function doctorFixture(home: string) {
  const dir = join(home, "plugins-create/price-scout")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "open-bot.plugin.json"), doctorManifest)
  writeFileSync(join(dir, "CONFIG.md"), "# price-scout config guide\n")
  return dir
}

test("doctor requires private loopback verification and preserves the first Bun error", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-doctor-"))
  try {
    const dir = doctorFixture(home)
    writeFileSync(join(dir, "http.test.ts"), "")
    const bin = fakeCurl(
      home,
      JSON.stringify({ ok: true, approved: true, revision: "a".repeat(64) }),
    )
    const sandbox = join(bin, "ob-sandbox")
    writeFileSync(
      sandbox,
      `#!/bin/sh
case "$*" in
  'check --loopback') test -f "$HOME/verified" ;;
  'run --loopback --copy -- bun --install=disable test'|'run --loopback --copy -- bun --install=disable --config='*' test')
    touch "$HOME/ran"
    seq 30
    echo 'TypeError: first cause' >&2
    seq 30
    echo '68 fail'
    exit 1 ;;
  *) exit 2 ;;
esac
`,
    )
    chmodSync(sandbox, 0o755)
    const refused = await run(home, ["doctor", dir], bin)
    expect(refused.code).toBe(1)
    expect(existsSync(join(home, "ran"))).toBe(false)
    writeFileSync(join(home, "verified"), "")
    const failed = await run(home, ["doctor", dir], bin)
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain("TypeError: first cause")
    expect(failed.stderr).toContain("68 fail")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin doctor falls back to gh/git when raw.githubusercontent 404s", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-doctor-"))
  try {
    flakyRawCurl(home, true)
    const bin = join(home, "bin")
    writeFileSync(
      join(bin, "gh"),
      '#!/bin/sh\n[ "$1" = api ] && echo shpaw415/price-scout\n',
    )
    chmodSync(join(bin, "gh"), 0o755)
    writeFileSync(
      join(bin, "git"),
      "#!/bin/sh\necho 'abc123\trefs/tags/v0.1.0'\n",
    )
    chmodSync(join(bin, "git"), 0o755)
    const dir = doctorFixture(home)
    const result = await run(home, ["doctor", dir], bin)
    expect(result.stderr).not.toContain("parameter not set")
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("via gh api")
    expect(result.stdout).toContain("release tag: v0.1.0 exists")
    expect(result.stdout).toContain("config guide: CONFIG.md ok")
    expect(result.stdout).toContain("ready: ob-plugin publish")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin doctor reports unreachable repo and missing tag without fallbacks", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-doctor-"))
  try {
    flakyRawCurl(home, true)
    const bin = join(home, "bin")
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n")
    chmodSync(join(bin, "gh"), 0o755)
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(bin, "git"), 0o755)
    const dir = doctorFixture(home)
    const result = await run(home, ["doctor", dir], bin)
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("repo: NOT reachable")
    expect(result.stdout).toContain("release tag: v0.1.0 missing")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

const webhookState =
  '{"enabled":true,"secured":true,"path":"/hooks/uid/hook-pro/","secret":"s3cret","publicUrl":"https://open.test/hooks/uid/hook-pro/"}'

test("ob-plugin endpoint reports the url and raw secret", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-endpoint-"))
  try {
    const bin = fakeCurl(home, webhookState)
    const status = await run(home, ["endpoint", "hook-pro"], bin)
    expect(status.code).toBe(0)
    const parsed = JSON.parse(status.stdout)
    expect(parsed).toEqual({
      pluginId: "hook-pro",
      enabled: true,
      secured: true,
      secret: "s3cret",
      url: "https://open.test/hooks/uid/hook-pro/",
    })
    expect(readFileSync(join(home, "curl.args"), "utf8")).toContain(
      "/api/plugins/installed/hook-pro/webhook",
    )

    const url = await run(home, ["endpoint", "hook-pro", "url"], bin)
    expect(url.stdout).toBe("https://open.test/hooks/uid/hook-pro/\n")

    const secret = await run(home, ["endpoint", "hook-pro", "secret"], bin)
    expect(secret.code).toBe(0)
    expect(secret.stdout).toBe("s3cret\n")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

const verifyAnswer = {
  pluginId: "hook-pro",
  publicOrigin: "https://open.test",
  build: { matches: true, local: "abc123", public: "abc123" },
  route: "/api/info",
  internal: { status: 200 },
  public: { status: 200 },
  ok: true,
  notes: [] as string[],
}

test("ob-plugin endpoint --verify prints the human lines and one JSON line", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-endpoint-"))
  try {
    const bin = fakeCurl(home, JSON.stringify(verifyAnswer))
    const result = await run(home, ["endpoint", "hook-pro", "--verify"], bin)
    expect(result.code).toBe(0)
    expect(readFileSync(join(home, "curl.args"), "utf8")).toContain(
      "/api/plugins/installed/hook-pro/endpoint/verify",
    )
    const args = readFileSync(join(home, "curl.args"), "utf8").split("\n")
    expect(args[args.indexOf("-m") + 1]).toBe("75")
    expect(args).not.toContain("-d")
    const lines = result.stdout.trim().split("\n")
    expect(lines).toContain("origin: https://open.test")
    expect(lines).toContain("build: match (abc123)")
    expect(lines).toContain("route: /api/info")
    expect(lines).toContain("status: internal 200, public 200")
    expect(lines).toContain("verdict: ok")
    expect(JSON.parse(lines[lines.length - 1] ?? "")).toEqual(verifyAnswer)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin endpoint --verify names a mismatched build and a differing status, and exits 1", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-endpoint-"))
  try {
    const answer = {
      ...verifyAnswer,
      build: { matches: false, local: "abc123", public: "zzz999" },
      public: { status: 404 },
      ok: false,
      notes: ["the public origin answers 404 where this control plane answers 200"],
    }
    const bin = fakeCurl(home, JSON.stringify(answer))
    const result = await run(home, ["endpoint", "hook-pro", "--verify"], bin)
    expect(result.code).toBe(1)
    expect(result.stdout).toContain(
      "build: MISMATCH — public zzz999, this control plane abc123",
    )
    expect(result.stdout).toContain("status: internal 200, public 404")
    expect(result.stdout).toContain("note: the public origin answers 404")
    expect(result.stdout).toContain("verdict: FAILED")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin endpoint --verify on an older control plane asks for an update", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-endpoint-"))
  try {
    const bin = fakeCurl(home, '{"error":"not found"}')
    const result = await run(home, ["endpoint", "hook-pro", "--verify"], bin)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      "control plane older than this CLI — update it first",
    )
    expect(result.stdout).toBe("")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin endpoint --verify prints the route's own refusal", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-endpoint-"))
  try {
    const bin = fakeCurl(home, '{"error":"hook-pro is not installed"}')
    const result = await run(home, ["endpoint", "hook-pro", "--verify"], bin)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("hook-pro is not installed")
    expect(result.stderr).not.toContain("older than this CLI")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin endpoint sets, generates, and clears the secret", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-endpoint-"))
  try {
    const bin = fakeCurl(home, '{"ok":true,"secured":true}')

    const set = await run(
      home,
      ["endpoint", "hook-pro", "secret", "hunter2"],
      bin,
    )
    expect(set.code).toBe(0)
    expect(set.stdout).toContain("secret set for hook-pro")
    expect(JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))).toEqual({
      secret: "hunter2",
    })

    const generated = await run(
      home,
      ["endpoint", "hook-pro", "secret", "--generate"],
      bin,
    )
    expect(generated.code).toBe(0)
    expect(generated.stdout.trim()).toMatch(/^[0-9a-f]{48}$/)

    const clear = await run(home, ["endpoint", "hook-pro", "clear"], bin)
    expect(clear.code).toBe(0)
    expect(readFileSync(join(home, "curl.body"), "utf8")).toBe('{"secret": ""}')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin endpoint secret exits 1 when no secret is set", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-endpoint-"))
  try {
    const bin = fakeCurl(
      home,
      '{"enabled":true,"secured":false,"path":"/hooks/uid/hook-pro/","secret":null,"publicUrl":"https://open.test/hooks/uid/hook-pro/"}',
    )
    const result = await run(home, ["endpoint", "hook-pro", "secret"], bin)
    expect(result.code).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("no secret set for hook-pro")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("an HTML error page fails with a digest instead of being echoed", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-html-"))
  try {
    const bin = fakeCurl(
      home,
      "<html><body><h1>error code: 524</h1></body></html>",
    )
    const result = await run(home, ["list"], bin)
    expect(result.code).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("non-JSON error page")
    expect(result.stderr).toContain("error code: 524")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("list reserves skill sync retry advice for OpenViking failures", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-warnings-"))
  try {
    const missing = 'persona "OpenViking" allows unknown skill "missing"'
    const failed =
      "plugin skill radar could not be synced to OpenViking: quota reached"
    const plugins = [
      [],
      [missing],
      [failed],
      [missing, failed],
      ["OpenViking is unreachable — plugin skills were not synced: offline"],
    ].map((warnings, i) => ({
      pluginId: `p${i}`,
      version: "1.0.0",
      enabled: true,
      name: "Demo",
      description: "Demo plugin",
      warnings,
    }))
    const bin = fakeCurl(home, JSON.stringify({ plugins }))
    const result = await run(home, ["list"], bin)
    expect(result.code).toBe(0)
    const lines = result.stdout.trim().split("\n")
    expect(lines).toHaveLength(plugins.length)
    expect(lines[0]).not.toContain("warning")
    expect(lines[1]).toContain("(install warning — check Config → Plugins)")
    expect(lines[1]).not.toContain("re-run")
    for (const line of lines.slice(2))
      expect(line).toContain("(skill sync warning — re-run the install)")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a team pack's install is named, and updating it from a desktop is refused with the way to the pack", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-pack-"))
  try {
    const install = (over: Record<string, unknown>) => ({
      pluginId: "plugin",
      version: "1.0.0",
      name: "Plugin",
      description: "Demo",
      source: "marketplace",
      enabled: true,
      manifest: {},
      ...over,
    })
    const bin = fakeCurl(
      home,
      JSON.stringify({
        plugins: [
          // A pack provides this one: its version is the pack's.
          install({ pluginId: "held", name: "Held", managed: true }),
          install({ pluginId: "mine", name: "Mine", version: "2.0.0" }),
          // A removed pack left this one behind.
          install({
            pluginId: "gone",
            name: "Gone",
            enabled: false,
            packReleased: true,
          }),
        ],
        configured: false,
        policy: "manual",
      }),
    )
    const listed = await run(home, ["list"], bin)
    expect(listed.code, listed.stderr).toBe(0)
    expect(listed.stdout).toContain("held v1.0.0 (team pack)")
    expect(listed.stdout).toContain("gone v1.0.0 (disabled) (pack removed)")
    expect(listed.stdout).not.toContain("mine v2.0.0 (team pack)")
    expect(listed.stdout).not.toContain("mine v2.0.0 (pack removed)")

    // `ob-plugin outdated` does not read as "all up to date" for it.
    const outdated = await run(home, ["outdated"], bin)
    expect(outdated.code, outdated.stderr).toBe(0)
    expect(outdated.stdout).toContain("all installed plugins are up to date")
    expect(outdated.stderr).toContain(
      "1 installed plugin(s) come from a team pack",
    )
    expect(outdated.stderr).toContain("ob-pack update <pack ID> <plugin>")

    // Updating it — the newest, or a pinned version — installs nothing and
    // names where the update happens.
    for (const args of [
      ["update", "held"],
      ["update", "held", "2.0.0"],
    ]) {
      const refused = await run(home, args, bin)
      expect(refused.code, args.join(" ")).toBe(1)
      expect(refused.stdout, args.join(" ")).toBe("")
      expect(refused.stderr).toContain(
        "held is managed by a team pack: its version is the pack's",
      )
      expect(refused.stderr).toContain(
        "ob-pack update <pack ID> held moves it for every recipient",
      )
      expect(refused.stderr).toContain(
        "anywhere else: ask a team administrator to update it from the pack",
      )
    }
    // Only the installed list was read; no install was sent.
    expect(existsSync(join(home, "curl.body"))).toBe(false)
    expect(readFileSync(join(home, "curl.args"), "utf8")).toContain(
      "/api/plugins/installed",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a pinned update needs no installed list: an unreadable one is left to the install to report", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-nolist-"))
  try {
    // A control plane that answers nothing useful for the installed list.
    const bin = fakeCurl(home, '{"error":"not found","code":"not_found"}')
    // Without a version the list is what names the newest: its failure is
    // the command's, and nothing is installed.
    const newest = await run(home, ["update", "mine"], bin)
    expect(newest.code).toBe(1)
    expect(newest.stderr).toContain("ob-plugin: not found")
    expect(existsSync(join(home, "curl.body"))).toBe(false)
    // With a version pinned, the install is sent all the same, and whatever
    // the control plane refuses there is reported as before.
    const pinned = await run(home, ["update", "mine", "2.0.0"], bin)
    expect(pinned.code).toBe(1)
    expect(readFileSync(join(home, "curl.body"), "utf8")).toContain(
      '"version": "2.0.0"',
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin new ships smoke.test.ts, the config-guide reviewer note, and the app tab kind", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-new-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        project: { id: "p1", path: join(home, "plugins-create/price-scout") },
      }),
    )
    const result = await run(
      home,
      ["new", "price-scout", "--template", "plain"],
      bin,
    )
    expect(result.code).toBe(0)
    const dir = join(home, "plugins-create/price-scout")
    // S4: a runnable smoke test ships with the scaffold.
    expect(existsSync(join(dir, "smoke.test.ts"))).toBe(true)
    const readme = readFileSync(join(dir, "README.md"), "utf8")
    // S1: the quick-reference documents the tab kind the scaffold itself uses.
    expect(readme).toContain("kind: app|page|iframe")
    expect(readme).toContain("run?: prompt|script|both|auto")
    expect(readme).toContain("type?: string|bool|number|enum")
    // DOC5: CONFIG.md is a review input — the template says so.
    const config = readFileSync(join(dir, "CONFIG.md"), "utf8")
    expect(config).toContain("marketplace security")
    expect(config).toContain("complete and verify the setup yourself")
    expect(config).toContain("safe defaults")
    expect(config).toContain("--request config/KEY")
    expect(config).toContain("--request vault/SLUG --session SESSION")
    expect(config).not.toContain("SLUG=value")
    expect(config).not.toContain("Walk them through it step by step")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin new states the size budget in its output and README", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-new-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        project: { id: "p1", path: join(home, "plugins-create/price-scout") },
      }),
    )
    const result = await run(
      home,
      ["new", "price-scout", "--template", "plain"],
      bin,
    )
    expect(result.code).toBe(0)
    // The numbers are interpolated from the same constants validate measures
    // against, so the scaffold can never state a stale window.
    expect(result.stdout).toContain(
      "size budget: files[] payloads are security-reviewed up to 250000 chars per file and 500000 chars in total",
    )
    expect(result.stdout).toContain("33554432 bytes at install")
    expect(result.stdout).toContain(
      "second files[] payload the page loads lazily",
    )
    const readme = readFileSync(
      join(home, "plugins-create/price-scout/README.md"),
      "utf8",
    )
    expect(readme).toContain(
      "at most 250000 chars of any one file and 500000 chars",
    )
    expect(readme).toContain("under 33554432 bytes at install")
    expect(readme).toContain("payloads.md")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("doctor points a broken plugin tour at the manifest-aware validator", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-tour-"))
  try {
    flakyRawCurl(home, false)
    const dir = doctorFixture(home)
    writeFileSync(
      join(dir, "open-bot.plugin.json"),
      JSON.stringify({
        ...JSON.parse(doctorManifest),
        dashboard: {
          tabs: [{ id: "stock", kind: "app" }],
          tours: [{ id: "intro", source: "tour.json" }],
        },
      }),
    )
    const result = await run(home, ["doctor", dir], join(home, "bin"))
    expect(result.code).toBe(1)
    expect(result.stdout).toContain(
      `ob-tour validate "${dir}/tour.json" --plugin "${dir}"`,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin doctor fails when a declared files[] source is missing", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-doctor-"))
  try {
    flakyRawCurl(home, true)
    const bin = join(home, "bin")
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n")
    chmodSync(join(bin, "gh"), 0o755)
    const dir = doctorFixture(home)
    writeFileSync(
      join(dir, "open-bot.plugin.json"),
      JSON.stringify({
        id: "price-scout",
        version: "0.1.0",
        repo: "shpaw415/price-scout",
        files: [{ name: "gone.ts", source: "server/gone.ts" }],
      }),
    )
    const result = await run(home, ["doctor", dir], bin)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("missing from the plugin directory")
    expect(result.stderr).toContain("server/gone.ts")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ---- validate: one unambiguous outcome (#297) -------------------------------
// The last stdout line is the only verdict: `valid` | `valid with warnings`
// (exit 0) | `rejected for publish: <reason>` (exit 1). A receipt written
// from the text must never read "valid, exit 0" for a plugin the publish
// rejects, so no check prints a verdict of its own.

type FixtureFile = {
  name: string
  source: string
  exec?: boolean
  // A number writes that many bytes (for window tests); a string is the body.
  body: string | number
  vendored?: { name: string; version: string; path: string }
}

function pluginFixture(
  home: string,
  files: FixtureFile[],
  manifestExtra: Record<string, unknown> = {},
) {
  const dir = join(home, "plugins-create/price-scout")
  mkdirSync(dir, { recursive: true })
  for (const file of files) {
    mkdirSync(dirname(join(dir, file.source)), { recursive: true })
    writeFileSync(
      join(dir, file.source),
      typeof file.body === "number" ? "x".repeat(file.body) : file.body,
    )
  }
  writeFileSync(
    join(dir, "open-bot.plugin.json"),
    JSON.stringify({
      id: "price-scout",
      version: "0.1.0",
      repo: "shpaw415/price-scout",
      files: files.map(({ name, source, exec, vendored }) => ({
        name,
        source,
        ...(exec === undefined ? {} : { exec }),
        ...(vendored === undefined ? {} : { vendored }),
      })),
      ...manifestExtra,
    }),
  )
  return dir
}

const TINY_PAGE: FixtureFile[] = [
  {
    name: "server.ts",
    source: "server/server.ts",
    body: 'Bun.serve({ port: Number(process.env.OPEN_BOT_PAGE_PORT ?? 4740), fetch() { return new Response("ok") } })\n',
  },
  {
    name: "index.html",
    source: "server/index.html",
    exec: false,
    body: '<!doctype html><html><head><link rel="stylesheet" href="./styles.css" /></head><body><p id="status">x</p><script type="module" src="./app.ts"></script></body></html>\n',
  },
  {
    name: "app.ts",
    source: "server/app.ts",
    exec: false,
    body: 'const status = document.getElementById("status") as HTMLElement | null\nconst res = await fetch("api/ping")\n',
  },
  {
    name: "styles.css",
    source: "server/styles.css",
    exec: false,
    body: "body { margin: 0 }\n",
  },
]
const DASHBOARD = {
  dashboard: { pages: { entry: "server.ts", ui: "server/index.html" } },
}
const VALIDATE_OK = JSON.stringify({
  ok: true,
  permissions: ["Installs 4 payload files"],
})

// PATH without a bun binary: the build check must downgrade to a warning.
function pathWithoutBun(bin: string) {
  const kept = (process.env.PATH ?? "").split(":").filter((entry) => {
    if (entry === "" || entry.endsWith(".bun/bin")) return false
    return !existsSync(join(entry, "bun"))
  })
  return [bin, ...kept].join(":")
}

async function runValidate(
  home: string,
  dir: string,
  args: string[] = [],
  env: Record<string, string> = {},
  answer = VALIDATE_OK,
) {
  const bin = fakeCurl(home, answer)
  const proc = Bun.spawn(["sh", script, "validate", dir, ...args], {
    env: {
      ...process.env,
      HOME: home,
      OPEN_BOT_LLM_TOKEN: "test",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      CURL_ARGS: join(home, "curl.args"),
      CURL_BODY: join(home, "curl.body"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const lines = stdout.trimEnd().split("\n")
  return { code, stdout, stderr, last: lines[lines.length - 1] ?? "" }
}

test("ob-plugin validate warns that an oversize payload file publishes as unreviewed", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, [
      ...TINY_PAGE.filter((file) => file.name !== "styles.css"),
      {
        name: "styles.css",
        source: "server/styles.css",
        exec: false,
        body: 250_001,
      },
    ])
    const result = await runValidate(home, dir)
    expect(result.code).toBe(0)
    expect(result.last).toBe("valid with warnings")
    expect(result.stdout).toContain('"server/styles.css" is 250001 chars')
    expect(result.stdout).toContain("250000-char automated security-review window per file")
    expect(result.stdout).toContain("unreviewed")
    expect(result.stdout).not.toMatch(/^rejected for publish/m)
    expect(result.stderr).not.toContain("parameter not set")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate ends with valid and exit 0 inside the review windows", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, TINY_PAGE, DASHBOARD)
    const result = await runValidate(home, dir)
    expect(result.code).toBe(0)
    expect(result.last).toBe("valid")
    expect(result.stdout).toMatch(
      /^ui build: ok — bundle \d+ bytes of 33554432 \(headroom \d+\)$/m,
    )
    expect(result.stdout).toContain(" - Installs 4 payload files")
    expect(result.stdout).not.toMatch(/^rejected for publish/m)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate reports an advisory-only plugin as valid with warnings, exit 0", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, TINY_PAGE, DASHBOARD)
    // Without bun the UI build check is skipped: unverified, not rejected.
    const bin = join(home, "bin")
    mkdirSync(bin, { recursive: true })
    const result = await runValidate(home, dir, [], {
      PATH: pathWithoutBun(bin),
    })
    expect(result.code).toBe(0)
    expect(result.last).toBe("valid with warnings")
    expect(result.stdout).toContain("warning: bun not found")
    expect(result.stdout).not.toMatch(/^valid$/m)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate names a missing declared source, a failed manifest, and a failed build as rejections", async () => {
  // (a) a declared files[] source that is not on disk
  const missing = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    // The manifest declares a source the checkout never ships.
    const dir = pluginFixture(missing, [], {
      files: [{ name: "gone.ts", source: "server/gone.ts" }],
    })
    const result = await runValidate(missing, dir)
    expect(result.code).toBe(1)
    expect(result.last).toBe(
      'rejected for publish: declared files[] source "server/gone.ts" is missing from the plugin directory — fix the spelling or add the file (the release review cannot read it, and the install would only 404 later)',
    )
    expect(result.stdout).not.toMatch(/^valid/m)
  } finally {
    rmSync(missing, { recursive: true, force: true })
  }
  // (b) the control plane rejects the manifest: issues listed, one outcome
  const invalid = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(invalid, [])
    const bin = fakeCurl(
      invalid,
      JSON.stringify({
        ok: false,
        issues: [
          { path: "files[0]", message: "file.name must match a file name" },
        ],
      }),
    )
    const proc = Bun.spawn(["sh", script, "validate", dir], {
      env: {
        ...process.env,
        HOME: invalid,
        OPEN_BOT_LLM_TOKEN: "test",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        CURL_ARGS: join(invalid, "curl.args"),
        CURL_BODY: join(invalid, "curl.body"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, , code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const last = stdout.trimEnd().split("\n").pop() ?? ""
    expect(code).toBe(1)
    expect(stdout).toContain(" - files[0]: file.name must match a file name")
    expect(last).toBe(
      "rejected for publish: the manifest failed validation (1 issue(s) listed above)",
    )
    expect(stdout).not.toContain("\ninvalid\n")
  } finally {
    rmSync(invalid, { recursive: true, force: true })
  }
  // (c) the dashboard UI does not build
  const broken = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(
      broken,
      TINY_PAGE.map((file) =>
        // JSX in a .ts file is a syntax error for bun's transpiler (an
        // unused import would be dropped before resolution and build fine).
        file.name === "app.ts"
          ? {
              ...file,
              body: 'const el = document.querySelector("p")!\nel.innerHTML = <b>jsx</b>\n',
            }
          : file,
      ),
      DASHBOARD,
    )
    const result = await runValidate(broken, dir)
    expect(result.code).toBe(1)
    expect(result.last).toMatch(
      /^rejected for publish: the dashboard UI build failed for dashboard\.pages\.ui "server\/index\.html"/,
    )
    expect(result.stderr).toContain("Syntax Error")
    expect(result.stdout).not.toMatch(/^valid/m)
  } finally {
    rmSync(broken, { recursive: true, force: true })
  }
})

test("ob-plugin validate says unverified, not rejected, when the control plane does not answer", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, TINY_PAGE)
    const bin = fakeCurl(home, "", true)
    const proc = Bun.spawn(["sh", script, "validate", dir], {
      env: {
        ...process.env,
        HOME: home,
        OPEN_BOT_LLM_TOKEN: "test",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        CURL_ARGS: join(home, "curl.args"),
        CURL_BODY: join(home, "curl.body"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, , code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(code).toBe(1)
    const last = stdout.trimEnd().split("\n").pop() ?? ""
    expect(last).toMatch(
      /^unverified: the control plane did not answer the manifest check/,
    )
    // nothing local is wrong, so this is not a rejection — and never a pass
    expect(stdout).not.toMatch(/^rejected for publish/m)
    expect(stdout).not.toMatch(/^valid/m)
    // --json says the same thing
    const asJson = Bun.spawn(["sh", script, "validate", dir, "--json"], {
      env: {
        ...process.env,
        HOME: home,
        OPEN_BOT_LLM_TOKEN: "test",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        CURL_ARGS: join(home, "curl.args"),
        CURL_BODY: join(home, "curl.body"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [jsonOut, , jsonCode] = await Promise.all([
      new Response(asJson.stdout).text(),
      new Response(asJson.stderr).text(),
      asJson.exited,
    ])
    expect(jsonCode).toBe(1)
    const doc = JSON.parse(jsonOut)
    expect(doc.valid).toBe(false)
    expect(doc.verdict).toBe("unverified")
    expect(doc.outcome).toBe(last)
    expect(doc.manifest.verified).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate --json reports one JSON document consistent with the exit code", async () => {
  // rejected (missing declared source)
  const rejected = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(rejected, [
      {
        name: "gone.css",
        source: "server/gone.css",
        exec: false,
        body: "body{}",
      },
    ])
    rmSync(join(dir, "server/gone.css"))
    const result = await runValidate(rejected, dir, ["--json"])
    expect(result.code).toBe(1)
    const doc = JSON.parse(result.stdout)
    expect(doc.valid).toBe(false)
    expect(doc.outcome).toMatch(/^rejected for publish: /)
    expect(doc.errors).toHaveLength(1)
    expect(doc.errors[0]).toContain('"server/gone.css" is missing')
    expect(doc.warnings).toEqual([])
    expect(doc.manifest).toMatchObject({ ok: true, verified: true })
  } finally {
    rmSync(rejected, { recursive: true, force: true })
  }
  // valid
  const valid = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(valid, TINY_PAGE, DASHBOARD)
    const result = await runValidate(valid, dir, ["--json"])
    expect(result.code).toBe(0)
    const doc = JSON.parse(result.stdout)
    expect(doc.valid).toBe(true)
    expect(doc.outcome).toBe("valid")
    expect(doc.errors).toEqual([])
    expect(doc.warnings).toEqual([])
    expect(doc.reason).toBeNull()
    expect(doc.ui).toMatchObject({ entry: "server/index.html" })
    expect(typeof doc.ui.bundleBytes).toBe("number")
  } finally {
    rmSync(valid, { recursive: true, force: true })
  }
})

test("ob-plugin validate rejects an unknown option as a usage error", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, [])
    const result = await runValidate(home, dir, ["--yaml"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("unknown option: --yaml")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ---- validate/doctor size preflight (#294) ------------------------------------
// The review windows (1,000,000 chars per files[] payload, 2,000,000 in
// total) and the installer's 8 MB bundle cap used to surface only after a
// vendor bundle was inlined. Both commands now measure the declared sources
// on disk first and print the budget before anything is built.

const hasIconv = Boolean(Bun.which("iconv"))

// Page fixture whose sizes are known: a CSS file of `cssChars` spaces (valid
// CSS at any length) and one non-ASCII app.ts — "é" is 2 UTF-8 bytes and 1
// UTF-16 unit, "😀" is 4 bytes and 2 units, exactly how the marketplace
// review counts characters.
function budgetPage(cssChars: number): FixtureFile[] {
  return [
    TINY_PAGE[0] as FixtureFile,
    TINY_PAGE[1] as FixtureFile,
    {
      name: "app.ts",
      source: "server/app.ts",
      exec: false,
      body: 'const label = "é😀"\n',
    },
    {
      name: "styles.css",
      source: "server/styles.css",
      exec: false,
      body: " ".repeat(cssChars),
    },
  ]
}
// bytes: 15 + 2 + 4 + 1 + 1 = 23; UTF-16 units: 15 + 1 + 2 + 1 + 1 = 20
const APP_TS_BYTES = 23
const APP_TS_CHARS = hasIconv ? 20 : APP_TS_BYTES

test("ob-plugin validate prints the size budget before any build with the measured numbers", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-budget-"))
  try {
    const dir = pluginFixture(home, budgetPage(2500), DASHBOARD)
    const result = await runValidate(home, dir)
    expect(result.code).toBe(0)
    expect(result.last).toBe("valid")
    const out = result.stdout
    const tableAt = out.indexOf(
      "size budget — declared files[] sources measured on disk, before any build",
    )
    const buildAt = out.indexOf("ui build: ok — bundle ")
    expect(tableAt).toBeGreaterThanOrEqual(0)
    // The budget is printed before the manifest check and the build, and the
    // build line reports the measured bundle against the cap.
    expect(tableAt).toBeLessThan(out.indexOf("manifest: ok"))
    expect(tableAt).toBeLessThan(buildAt)
    expect(out).toContain("server/styles.css")
    expect(out).toMatch(/server\/styles\.css\s+2500\s+\/ 250000\s+247500/)
    expect(out).toMatch(
      new RegExp(`server/app\\.ts\\s+${APP_TS_CHARS}\\s+/ 250000\\s+`),
    )
    const serverTs = TINY_PAGE[0]?.body as string
    const indexHtml = TINY_PAGE[1]?.body as string
    const total = serverTs.length + indexHtml.length + APP_TS_CHARS + 2500
    expect(out).toMatch(
      new RegExp(
        `payload total \\(4 files\\)\\s+${total}\\s+/ 500000\\s+${500_000 - total}`,
      ),
    )
    expect(out).toMatch(
      /open-bot\.plugin\.json \(sorted, compact\)\s+\d+\s+\/ 250000\s+/,
    )
    expect(out).toMatch(
      /ui bundle \(built from server\/index\.html\)\s+-\s+33554432 bytes\s+measured after the build/,
    )
    const built =
      /ui build: ok — bundle (\d+) bytes of 33554432 \(headroom (\d+)\)/.exec(
        out,
      )
    expect(built).not.toBeNull()
    expect(Number(built?.[1]) + Number(built?.[2])).toBe(33_554_432)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a payload near the window is a headroom warning, never a rejection", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-budget-"))
  try {
    const dir = pluginFixture(home, budgetPage(212_500), DASHBOARD)
    const result = await runValidate(home, dir)
    expect(result.code).toBe(0)
    expect(result.last).toBe("valid with warnings")
    expect(result.stdout).toMatch(
      /warning: payload file "server\/styles\.css" is at 85% of the 250000-char per-file security-review window \(37500 chars left\)/,
    )
    expect(result.stdout).toMatch(
      /server\/styles\.css\s+212500\s+\/ 250000\s+37500/,
    )
    expect(result.stdout).not.toContain("rejected for publish")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the budget table marks an oversize file over by the exact amount and warns about unreviewed publish", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-budget-"))
  try {
    const dir = pluginFixture(home, budgetPage(250_001))
    const result = await runValidate(home, dir)
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(
      /server\/styles\.css\s+250001\s+\/ 250000\s+over by 1/,
    )
    expect(result.last).toBe("valid with warnings")
    expect(result.stdout).toContain(
      'warning: payload file "server/styles.css" is 250001 chars',
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate rejects a dashboard bundle past the installer's 32 MB cap", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-budget-"))
  try {
    // Every declared source is tiny; an undeclared 26 MB asset the page
    // imports inflates the built bundle to ~34.7 MB of base64 — a shape the
    // installer refuses at install time (ui_build_size), previously invisible
    // until then.
    const dir = pluginFixture(
      home,
      [
        TINY_PAGE[0] as FixtureFile,
        {
          name: "index.html",
          source: "server/index.html",
          exec: false,
          body: '<!doctype html><html><body><img id="i" /><script type="module" src="./app.ts"></script></body></html>\n',
        },
        {
          name: "app.ts",
          source: "server/app.ts",
          exec: false,
          body: 'import art from "./big.png"\n;(document.getElementById("i") as HTMLImageElement).src = art\n',
        },
      ],
      DASHBOARD,
    )
    writeFileSync(join(dir, "server/big.png"), Buffer.alloc(26_000_000, 7))
    const result = await runValidate(home, dir)
    expect(result.code).toBe(1)
    expect(result.last).toMatch(
      /^rejected for publish: the dashboard UI bundle is \d+ bytes; the cap is 33554432 bytes — inline fewer or smaller assets/,
    )
    expect(result.stdout).toMatch(
      /ui build: built — bundle \d+ bytes of 33554432 \(over by \d+\)/,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 60_000)

const payload = (name: string, body: number | string): FixtureFile => ({
  name,
  source: `server/${name}`,
  exec: false,
  body,
})

test("ob-plugin validate keeps the warning lines visible beside a rejection", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, [
      payload("gone.js", "x"),
      payload("near.js", 212_500),
    ])
    rmSync(join(dir, "server/gone.js"))
    const result = await runValidate(home, dir)
    expect(result.code).toBe(1)
    expect(result.last).toMatch(
      /^rejected for publish: declared files\[\] source "server\/gone\.js" is missing/,
    )
    // the headroom warning on the other file is not swallowed by the verdict
    expect(result.stdout).toMatch(
      /^warning: payload file "server\/near\.js" is at 85% of the 250000-char per-file security-review window/m,
    )
    const doc = JSON.parse((await runValidate(home, dir, ["--json"])).stdout)
    expect(doc.valid).toBe(false)
    expect(doc.errors[0]).toMatch(/source "server\/gone\.js" is missing/)
    expect(doc.warnings.join("\n")).toContain('"server/near.js" is at 85%')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate lists several problems and counts them in the outcome", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, [
      payload("gone-0.js", "x"),
      payload("gone.js", "x"),
      payload("gone-too.js", "x"),
    ])
    rmSync(join(dir, "server/gone-0.js"))
    rmSync(join(dir, "server/gone.js"))
    rmSync(join(dir, "server/gone-too.js"))
    const result = await runValidate(home, dir)
    expect(result.code).toBe(1)
    expect(result.last).toMatch(
      /^rejected for publish: .*\(\+2 more problem\(s\) listed above\)$/,
    )
    // every problem is listed above the outcome, once each
    expect(result.stdout).toContain(
      '  - declared files[] source "server/gone.js" is missing from the plugin directory',
    )
    expect(result.stdout).toContain(
      '  - declared files[] source "server/gone-too.js" is missing from the plugin directory',
    )
    const doc = JSON.parse((await runValidate(home, dir, ["--json"])).stdout)
    expect(doc.outcome).toMatch(/\(\+2 more problem\(s\), see errors\[\]\)$/)
    expect(doc.errors).toHaveLength(3)
    // errors[0] is the reason, uncapped, so the two cannot disagree
    expect(doc.reason).toBe(doc.errors[0])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate warns on payloads past the total window (publishes as unreviewed)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    // each file fits its own window; together they exceed the automated review window
    const dir = pluginFixture(home, [
      payload("one.js", 220_000),
      payload("two.js", 220_000),
      payload("three.js", 220_000),
    ])
    const result = await runValidate(home, dir)
    expect(result.code).toBe(0)
    expect(result.last).toBe("valid with warnings")
    expect(result.stdout).toMatch(
      /warning: payload files total 660000 chars \(past the 500000-char automated security-review window\)/,
    )
    const doc = JSON.parse((await runValidate(home, dir, ["--json"])).stdout)
    expect(doc.budget.totalChars).toBe(660_000)
    expect(doc.budget.totalWindowChars).toBe(500_000)
    expect(doc.budget.perFileWindowChars).toBe(250_000)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate leaves CONFIG.md outside the payload windows", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    // far past the per-file window, and not counted against either
    const dir = pluginFixture(home, [
      { name: "CONFIG.md", source: "CONFIG.md", exec: false, body: 1_500_000 },
      payload("tiny.js", "export const x = 1\n"),
    ])
    const result = await runValidate(home, dir)
    expect(result.code).toBe(0)
    expect(result.last).toBe("valid")
    expect(result.stdout).toMatch(/CONFIG\.md\s+1500000\s+not counted/)
    const doc = JSON.parse((await runValidate(home, dir, ["--json"])).stdout)
    expect(doc.valid).toBe(true)
    expect(
      doc.budget.files.find(
        (row: { source: string }) => row.source === "CONFIG.md",
      ),
    ).toMatchObject({ chars: 1_500_000, counted: false })
    expect(doc.budget.totalChars).toBe("export const x = 1\n".length)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ---- validate: vendored payloads (#292) ----------------------------------------
// A files[] entry that declares `vendored` is exempt from both windows only
// when the control plane proves its bytes equal to the published npm
// file's. The CLI sends each declared file's sha256 with the validate
// request; the answer decides the budget row, the findings and the outcome.

const KATEX = { name: "katex", version: "0.19.1", path: "dist/katex.mjs" }
function vendoredPage(body: string | number) {
  return [
    payload("tiny.js", "export const x = 1\n"),
    {
      name: "katex.mjs",
      source: "vendor/katex.mjs",
      vendored: KATEX,
      body,
    },
  ]
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

test("ob-plugin validate leaves a verified vendored file outside both windows and sends its digest", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    // far past the per-file window: only the proof keeps it out
    const dir = pluginFixture(home, vendoredPage(1_500_000))
    const digest = sha256("x".repeat(1_500_000))
    const answer = JSON.stringify({
      ok: true,
      permissions: ["Installs 2 payload files"],
      vendored: [
        {
          index: 0,
          ...KATEX,
          state: "verified",
          sha256: digest,
          publishedAt: "2026-10-23T20:41:36.255Z",
        },
      ],
    })
    const result = await runValidate(home, dir, [], {}, answer)
    expect(result.code).toBe(0)
    expect(result.last).toBe("valid")
    expect(result.stdout).not.toContain("warning:")
    expect(result.stdout).toMatch(
      new RegExp(
        `vendor/katex\\.mjs\\s+1500000\\s+not counted\\s+\\(vendored katex@0\\.19\\.1 dist/katex\\.mjs, sha256 ${digest.slice(0, 16)}…\\)`,
      ),
    )
    // The total holds the ordinary payload alone.
    expect(result.stdout).toMatch(
      /payload total \(1 files\)\s+19\s+\/ 500000\s+499981/,
    )
    // The proof rode on the validate request: one digest per declared file,
    // each at the position its verdict is read back at; and the request
    // waits for the control plane's own 30s bound, not the 300s default.
    const sent = JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))
    expect(sent.vendored).toEqual([
      {
        index: 0,
        name: "katex",
        version: "0.19.1",
        path: "dist/katex.mjs",
        sha256: digest,
      },
    ])
    expect(sent.manifest.files.length).toBe(2)
    const curlArguments = readFileSync(join(home, "curl.args"), "utf8").split(
      "\n",
    )
    expect(curlArguments).toContain("-m")
    expect(curlArguments[curlArguments.indexOf("-m") + 1]).toBe("45")

    const doc = JSON.parse(
      (await runValidate(home, dir, ["--json"], {}, answer)).stdout,
    )
    expect(doc.valid).toBe(true)
    expect(doc.budget.vendored).toEqual([
      {
        source: "vendor/katex.mjs",
        name: "katex",
        version: "0.19.1",
        path: "dist/katex.mjs",
        sha256: digest,
        state: "verified",
        publishedSha256: digest,
        publishedAt: "2026-10-23T20:41:36.255Z",
        detail: null,
        counted: false,
      },
    ])
    expect(
      doc.budget.files.find(
        (row: { source: string }) => row.source === "vendor/katex.mjs",
      ),
    ).toMatchObject({ chars: 1_500_000, counted: false, vendored: true })
    expect(doc.budget.totalChars).toBe("export const x = 1\n".length)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate counts a vendored file whose bytes differ from the published one, and rejects", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, vendoredPage(350_000))
    const published = "f".repeat(64)
    const answer = JSON.stringify({
      ok: true,
      permissions: [],
      vendored: [
        {
          ...KATEX,
          state: "mismatch",
          sha256: published,
          detail: "the file's sha256 is …; the published file's is …",
        },
      ],
    })
    const result = await runValidate(home, dir, [], {}, answer)
    expect(result.code).toBe(1)
    // A tampered vendored file is still a rejection; the window exceedance is a warning.
    expect(result.last).toBe(
      `rejected for publish: files[] "vendor/katex.mjs" declares vendored katex@0.19.1 dist/katex.mjs, but its bytes differ from the published file (sha256 ${sha256("x".repeat(350_000)).slice(0, 16)} here, ${published.slice(0, 16)} published) — the declaration claims unmodified bytes: remove "vendored" from the entry or restore the published file`,
    )
    expect(result.stdout).toMatch(
      /vendor\/katex\.mjs\s+350000\s+\/ 250000\s+over by 100000/,
    )
    expect(result.stdout).toMatch(
      /\(declared vendored katex@0\.19\.1 dist\/katex\.mjs — the bytes differ from the published file \(sha256 [0-9a-f]{16} here, ffffffffffffffff published\)\)/,
    )
    const doc = JSON.parse(
      (await runValidate(home, dir, ["--json"], {}, answer)).stdout,
    )
    expect(doc.valid).toBe(false)
    expect(doc.errors).toHaveLength(1)
    expect(doc.errors[0]).toMatch(
      /^files\[] "vendor\/katex\.mjs" declares vendored/,
    )
    expect(doc.budget.vendored[0]).toMatchObject({
      state: "mismatch",
      publishedSha256: published,
      counted: true,
    })
    expect(doc.budget.totalChars).toBe(
      350_000 + "export const x = 1\n".length,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate counts a vendored file it could not prove, with a warning that says why", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    // In the window either way: the proof failing is a warning, not a
    // rejection — the file is an ordinary payload from here on.
    const dir = pluginFixture(home, vendoredPage("export const katex = {}\n"))
    const body = "export const katex = {}\n"
    const cases: [string, unknown, string, string, string][] = [
      [
        "the registry could not vouch for it",
        {
          ...KATEX,
          state: "unavailable",
          detail: "the registry answered 404 for katex@0.19.1",
        },
        "unavailable",
        "which could not be verified (the registry answered 404 for katex@0.19.1) — the publish counts this file against the security-review windows",
        "not verified: the registry answered 404 for katex@0.19.1",
      ],
      [
        "the control plane is older than this CLI",
        undefined,
        "unproven",
        'which was not proved (this control plane does not verify vendored files (no "vendored" in its answer) — update it, then validate again) — the publish counts this file against the security-review windows',
        'not verified: this control plane does not verify vendored files (no "vendored" in its answer) — update it, then validate again',
      ],
    ]
    for (const [label, verdict, state, warning, rowReason] of cases) {
      const answer = JSON.stringify({
        ok: true,
        permissions: [],
        ...(verdict === undefined ? {} : { vendored: [verdict] }),
      })
      const result = await runValidate(home, dir, [], {}, answer)
      expect(result.code, label).toBe(0)
      expect(result.last, label).toBe("valid with warnings")
      expect(result.stdout, label).toContain(
        `warning: files[] "vendor/katex.mjs" declares vendored katex@0.19.1 dist/katex.mjs, ${warning}`,
      )
      expect(result.stdout, label).not.toContain("(vendored katex@")
      // The row itself says why the file still counts.
      expect(result.stdout, label).toMatch(
        new RegExp(
          `katex\\.mjs\\s+24\\s+\\/ 250000\\s+\\d+\\n\\s+counted\\s+\\(declared vendored katex@0\\.19\\.1 dist\\/katex\\.mjs — ${rowReason.replace(/[()]/g, "\\$&")}\\)`,
        ),
      )
      expect(result.stdout, label).toMatch(/payload total \(2 files\)/)
      const doc = JSON.parse(
        (await runValidate(home, dir, ["--json"], {}, answer)).stdout,
      )
      expect(doc.valid, label).toBe(true)
      expect(doc.verdict, label).toBe("valid with warnings")
      expect(doc.budget.vendored[0], label).toMatchObject({
        source: "vendor/katex.mjs",
        state,
        counted: true,
      })
      expect(doc.budget.totalChars, label).toBe(
        body.length + "export const x = 1\n".length,
      )
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate reads each verdict back by its index, so a twin of a verified declaration cannot ride on it", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    // Two sources declare one published file: the first is the real thing,
    // the second a tampered copy of the same length.
    const genuineText = "x".repeat(300_000)
    const twinText = "y".repeat(300_000)
    const dir = pluginFixture(home, [
      payload("tiny.js", "export const x = 1\n"),
      {
        name: "katex.mjs",
        source: "vendor/katex.mjs",
        vendored: KATEX,
        body: genuineText,
      },
      {
        name: "twin.mjs",
        source: "vendor/twin.mjs",
        vendored: KATEX,
        body: twinText,
      },
    ])
    const genuine = sha256(genuineText)
    // An answer that names the declaration and not the file: both rows say
    // "verified" with the genuine digest. The twin's digest is not that one.
    const aliased = JSON.stringify({
      ok: true,
      permissions: [],
      vendored: [0, 1].map((index) => ({
        index,
        ...KATEX,
        state: "verified",
        sha256: genuine,
      })),
    })
    const result = await runValidate(home, dir, [], {}, aliased)
    expect(result.code).toBe(0)
    expect(result.last).toBe("valid with warnings")
    expect(result.stdout).toContain(
      'warning: payload file "vendor/twin.mjs" is 300000 chars',
    )
    expect(result.stdout).toContain(
      'warning: files[] "vendor/twin.mjs" declares vendored katex@0.19.1 dist/katex.mjs, which could not be verified (the control plane verified a different digest than the one this file has) — the publish counts this file against the security-review windows',
    )
    // The genuine file is exempt; the twin counts against both windows.
    expect(result.stdout).toMatch(
      /vendor\/katex\.mjs\s+300000\s+not counted\s+\(vendored katex@0\.19\.1 dist\/katex\.mjs, sha256 [0-9a-f]{16}…\)/,
    )
    expect(result.stdout).toMatch(/payload total \(2 files\)\s+300019/)

    // An answer that is about each file by its own digest.
    const indexed = JSON.stringify({
      ok: true,
      permissions: [],
      vendored: [
        { index: 0, ...KATEX, state: "verified", sha256: genuine },
        { index: 1, ...KATEX, state: "mismatch", sha256: genuine },
      ],
    })
    const byIndex = await runValidate(home, dir, [], {}, indexed)
    expect(byIndex.code).toBe(1)
    expect(byIndex.last).toBe(
      `rejected for publish: files[] "vendor/twin.mjs" declares vendored katex@0.19.1 dist/katex.mjs, but its bytes differ from the published file (sha256 ${sha256(twinText).slice(0, 16)} here, ${genuine.slice(0, 16)} published) — the declaration claims unmodified bytes: remove "vendored" from the entry or restore the published file`,
    )
    // The request named each file by its position.
    const sent = JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))
    expect(
      sent.vendored.map(
        (entry: { index: number; source?: string }) => entry.index,
      ),
    ).toEqual([0, 1])
    expect(sent.vendored[1].sha256).toBe(sha256(twinText))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate never reads a state it does not know as a pass", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, vendoredPage("export const katex = {}\n"))
    const answer = JSON.stringify({
      ok: true,
      permissions: [],
      vendored: [
        {
          index: 0,
          ...KATEX,
          state: "pending",
          detail: "queued at the registry",
        },
      ],
    })
    const result = await runValidate(home, dir, [], {}, answer)
    expect(result.code).toBe(0)
    expect(result.last).toBe("valid with warnings")
    expect(result.stdout).toContain(
      "which could not be verified (queued at the registry) — the publish counts this file",
    )
    expect(result.stdout).toMatch(/payload total \(2 files\)/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate names a malformed declaration as an error and counts the file", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    // A string where the declaration should be an object: the control plane
    // would refuse the manifest, and nothing here may break on it.
    for (const malformed of [
      "katex@0.19.1",
      false,
      { name: "katex", version: 1 },
    ]) {
      const dir = pluginFixture(home, [
        {
          name: "katex.mjs",
          source: "vendor/katex.mjs",
          exec: false,
          body: 300_000,
        },
      ])
      writeFileSync(
        join(dir, "open-bot.plugin.json"),
        JSON.stringify({
          id: "price-scout",
          version: "0.1.0",
          repo: "shpaw415/price-scout",
          files: [
            {
              name: "katex.mjs",
              source: "vendor/katex.mjs",
              exec: false,
              vendored: malformed,
            },
          ],
        }),
      )
      const result = await runValidate(home, dir)
      expect(result.code, JSON.stringify(malformed)).toBe(1)
      expect(result.stderr, JSON.stringify(malformed)).not.toContain("jq:")
      expect(result.last, JSON.stringify(malformed)).toMatch(
        /^rejected for publish: files\[\] "vendor\/katex\.mjs" declares vendored, but the vendored declaration is not an object with a string name, version and path — the declaration cannot be proved, and the publish counts this file against the security-review windows$/,
      )
      // Measured and counted like any payload: 300,000 chars, over the window.
      expect(result.stdout).toMatch(
        /vendor\/katex\.mjs\s+300000\s+\/ 250000\s+over by 50000/,
      )
      expect(result.stdout).toMatch(/payload total \(1 files\)\s+300000/)
      // Nothing was asked of the control plane for it.
      const sent = JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))
      expect("vendored" in sent, JSON.stringify(malformed)).toBe(false)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate names a sha256sum failure as an error and counts the file with its measured chars", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, vendoredPage(350_000))
    const bin = fakeCurl(home, VALIDATE_OK)
    // A machine where the digest cannot be computed.
    writeFileSync(join(bin, "sha256sum"), "#!/bin/sh\nexit 1\n")
    chmodSync(join(bin, "sha256sum"), 0o755)
    const proc = Bun.spawn(["sh", script, "validate", dir], {
      env: {
        ...process.env,
        HOME: home,
        OPEN_BOT_LLM_TOKEN: "test",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        CURL_ARGS: join(home, "curl.args"),
        CURL_BODY: join(home, "curl.body"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(code).toBe(1)
    const last = stdout.trimEnd().split("\n").pop() ?? ""
    expect(last).toBe(
      'rejected for publish: files[] "vendor/katex.mjs" declares vendored katex@0.19.1 dist/katex.mjs, but its sha256 could not be computed on this machine (sha256sum) — the declaration cannot be proved, and the publish counts this file against the security-review windows',
    )
    // Its declaration is well-formed, so the claim names it.
    expect(last).toContain("katex@0.19.1 dist/katex.mjs")
    expect(stderr).not.toContain("Illegal number")
    // The file's measured chars went against both windows; never a zero.
    expect(stdout).toMatch(
      /vendor\/katex\.mjs\s+350000\s+\/ 250000\s+over by 100000\n\s+counted\s+\(declared vendored katex@0\.19\.1 dist\/katex\.mjs — not verified: its sha256 could not be computed on this machine \(sha256sum\)\)/,
    )
    expect(stdout).toMatch(/payload total \(2 files\)\s+350019\s+\/ 500000/)
    expect(stdout).toContain('"vendor/katex.mjs" is 350000 chars')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate numbers the proofs it sends, so a file that is not sent moves no verdict", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    // The first declared file cannot be sent: its declaration is not one.
    // The second is the real thing, far past the window.
    const genuineText = "x".repeat(1_500_000)
    const dir = pluginFixture(home, [
      payload("tiny.js", "export const x = 1\n"),
      {
        name: "bad.mjs",
        source: "vendor/bad.mjs",
        vendored: "katex@0.19.1",
        body: "export const bad = 1\n",
      },
      {
        name: "katex.mjs",
        source: "vendor/katex.mjs",
        vendored: KATEX,
        body: genuineText,
      },
    ])
    const digest = sha256(genuineText)
    // One proof was asked for, and its verdict sits first in the answer.
    const answer = JSON.stringify({
      ok: true,
      permissions: [],
      vendored: [{ index: 0, ...KATEX, state: "verified", sha256: digest }],
    })
    const result = await runValidate(home, dir, [], {}, answer)
    // The malformed declaration is still an error — the only one: the real
    // file is exempt, read back where its own proof was sent.
    expect(result.code).toBe(1)
    expect(result.last).toBe(
      'rejected for publish: files[] "vendor/bad.mjs" declares vendored, but the vendored declaration is not an object with a string name, version and path — the declaration cannot be proved, and the publish counts this file against the security-review windows',
    )
    expect(result.stdout).toMatch(
      /vendor\/katex\.mjs\s+1500000\s+not counted\s+\(vendored katex@0\.19\.1 dist\/katex\.mjs, sha256 [0-9a-f]{16}…\)/,
    )
    // The ordinary payload and the malformed declaration: 19 + 21 chars.
    expect(result.stdout).toMatch(/payload total \(2 files\)\s+40\s+/)
    // The row of a declaration that has no package, version or path to
    // name does not pretend to one.
    expect(result.stdout).not.toContain("vendored @ —")
    expect(result.stdout).toMatch(
      /\(declared vendored — not verified: the vendored declaration is not an object with a string name, version and path\)/,
    )
    const sent = JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))
    expect(sent.vendored).toEqual([
      {
        index: 0,
        name: "katex",
        version: "0.19.1",
        path: "dist/katex.mjs",
        sha256: digest,
      },
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate tells a control plane that refused the manifest check from one that cannot be reached", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, TINY_PAGE)
    // A refusal that names its cause, and a time to wait.
    const limited = await runValidate(
      home,
      dir,
      [],
      {},
      JSON.stringify({
        error: "too many vendored checks at once",
        retryAfter: 7,
      }),
    )
    expect(limited.code).toBe(1)
    expect(limited.last).toBe(
      "unverified: the control plane refused the manifest check: too many vendored checks at once — retry after 7s — the local checks ran, the manifest itself is unverified; retry once the cause is fixed",
    )
    // An edge's page is a refusal too, named by what it is.
    const page = await runValidate(
      home,
      dir,
      [],
      {},
      "<html><body><h1>502 Bad Gateway</h1></body></html>",
    )
    expect(page.code).toBe(1)
    expect(page.last).toBe(
      "unverified: the control plane refused the manifest check: an answer without a verdict: 502 Bad Gateway — the local checks ran, the manifest itself is unverified; retry once the cause is fixed",
    )
    const empty = await runValidate(home, dir, [], {}, "")
    expect(empty.last).toBe(
      "unverified: the control plane refused the manifest check: an empty answer — the local checks ran, the manifest itself is unverified; retry once the cause is fixed",
    )
    // The outcome and its reason are the first problem, in the document as
    // on the line.
    const doc = JSON.parse(
      (await runValidate(home, dir, ["--json"], {}, '{"error":"bad request"}'))
        .stdout,
    )
    expect(doc.verdict).toBe("unverified")
    expect(doc.reason).toBe(
      "the control plane refused the manifest check: bad request — the local checks ran, the manifest itself is unverified; retry once the cause is fixed",
    )
    expect(doc.errors[0]).toBe(doc.reason)
    expect(doc.outcome).toBe(`unverified: ${doc.reason}`)

    const multiline = await runValidate(
      home,
      dir,
      ["--json"],
      {},
      JSON.stringify({ error: "line one\nline two" }),
    )
    expect(multiline.code).toBe(1)
    const multilineDoc = JSON.parse(multiline.stdout)
    expect(multilineDoc.verdict).toBe("unverified")
    expect(multilineDoc.reason).toContain("line one line two")
    expect(multilineDoc.reason).not.toContain("\n")
    expect(multilineDoc.errors[0]).toBe(multilineDoc.reason)

    const nonString = await runValidate(
      home,
      dir,
      ["--json"],
      {},
      JSON.stringify({ error: { nested: true } }),
    )
    expect(nonString.code).toBe(1)
    const nonStringDoc = JSON.parse(nonString.stdout)
    expect(nonStringDoc.verdict).toBe("unverified")
    expect(nonStringDoc.reason).toContain("an answer without a verdict")
    expect(nonStringDoc.errors[0]).toBe(nonStringDoc.reason)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate handles non-object verdicts and keeps identical twin vendored files at distinct indices", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const bigText = "x".repeat(1_200_000)
    const digest = sha256(bigText)
    const dir = pluginFixture(home, vendoredPage(bigText))
    for (const raw of ["oops", 42, true, null, []]) {
      const answer = JSON.stringify({
        ok: true,
        permissions: [],
        vendored: [raw],
      })
      const res = await runValidate(home, dir, [], {}, answer)
      expect(res.code, JSON.stringify(raw)).toBe(0)
      expect(res.stderr, JSON.stringify(raw)).not.toContain("jq:")
      expect(res.stdout, JSON.stringify(raw)).toContain(
        "the control plane's answer at index 0 is not an object",
      )
      expect(res.last, JSON.stringify(raw)).toBe("valid with warnings")
    }
    const shortRes = await runValidate(
      home,
      dir,
      [],
      {},
      JSON.stringify({ ok: true, permissions: [], vendored: [] }),
    )
    expect(shortRes.code).toBe(0)
    expect(shortRes.stderr).not.toContain("jq:")
    expect(shortRes.stdout).toContain(
      "the control plane returned no verdict at index 0",
    )
    expect(shortRes.last).toBe("valid with warnings")

    const twinHome = mkdtempSync(join(tmpdir(), "ob-plugin-validate-twin-"))
    try {
      const twinDir = pluginFixture(twinHome, [
        {
          name: "a.mjs",
          source: "vendor/a.mjs",
          exec: false,
          body: bigText,
          vendored: KATEX,
        },
        {
          name: "b.mjs",
          source: "vendor/b.mjs",
          exec: false,
          body: bigText,
          vendored: KATEX,
        },
      ])
      const twinAnswer = JSON.stringify({
        ok: true,
        permissions: [],
        vendored: [
          {
            index: 0,
            ...KATEX,
            state: "verified",
            sha256: digest,
            publishedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            index: 1,
            ...KATEX,
            state: "unavailable",
            detail: "budget ran out",
          },
        ],
      })
      const twinRes = await runValidate(twinHome, twinDir, [], {}, twinAnswer)
      expect(twinRes.code).toBe(0)
      expect(twinRes.stdout).toContain(
        'payload file "vendor/b.mjs" is 1200000 chars',
      )
      expect(twinRes.stdout).toContain("budget ran out")
      expect(twinRes.last).toBe("valid with warnings")
    } finally {
      rmSync(twinHome, { recursive: true, force: true })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate honours a verdict only from an answer whose manifest check passed, and does not break on what a verdict carries", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const bigText = "x".repeat(350_000)
    const dir = pluginFixture(home, vendoredPage(bigText))
    const window = (why: string) =>
      `payload file "vendor/katex.mjs" is 350000 chars (past the 250000-char automated security-review window per file) — publish will list this version as unreviewed so users are warned and install at their own risk; split or vendor it to get full automated review (${why})`
    // A failed manifest check that says "verified" anyway: nothing is exempt.
    const failed = JSON.stringify({
      ok: false,
      issues: [{ path: "id", message: "is taken" }],
      vendored: [
        {
          index: 0,
          ...KATEX,
          state: "verified",
          sha256: sha256(bigText),
        },
      ],
    })
    const result = await runValidate(home, dir, [], {}, failed)
    expect(result.code).toBe(1)
    const notProved =
      "the control plane's manifest check did not pass, so it was not proved"
    expect(result.stdout).toContain(
      `warning: files[] "vendor/katex.mjs" declares vendored katex@0.19.1 dist/katex.mjs, which was not proved (${notProved}) — the publish counts this file against the security-review windows`,
    )
    // The window the file then breaks says why its declaration exempted
    // nothing: a publish may print that line alone.
    expect(result.stdout).toContain(
      window(
        `declares vendored katex@0.19.1 dist/katex.mjs, which was not proved: ${notProved}`,
      ),
    )

    // A verdict whose reason, digest and date are not what they should be
    // is still a verdict: the file counts, with a reason that is a line.
    const labels: unknown[] = [{ code: 429 }, ["a", "b"], 12, null]
    for (const detail of labels) {
      const answer = JSON.stringify({
        ok: true,
        permissions: [],
        vendored: [
          {
            index: 0,
            ...KATEX,
            state: "unavailable",
            detail,
            sha256: { not: "a string" },
            publishedAt: 42,
          },
        ],
      })
      const odd = await runValidate(home, dir, [], {}, answer)
      const label = JSON.stringify(detail)
      expect(odd.stderr, label).not.toContain("jq:")
      expect(odd.stdout, label).toContain(
        "which could not be verified (the control plane's answer said no more) — the publish counts this file against the security-review windows",
      )
      expect(odd.stdout, label).toContain(
        window(
          "declares vendored katex@0.19.1 dist/katex.mjs, which the control plane could not verify: the control plane's answer said no more",
        ),
      )
    }
    // And one with its reason: the window error carries it.
    const said = await runValidate(
      home,
      dir,
      [],
      {},
      JSON.stringify({
        ok: true,
        permissions: [],
        vendored: [
          {
            index: 0,
            ...KATEX,
            state: "unavailable",
            detail: "the registry answered 404 for katex@0.19.1",
          },
        ],
      }),
    )
    expect(said.code).toBe(0)
    expect(said.last).toBe("valid with warnings")
    expect(said.stdout).toContain(
      window(
        "declares vendored katex@0.19.1 dist/katex.mjs, which the control plane could not verify: the registry answered 404 for katex@0.19.1",
      ),
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate stays unverified when the control plane does not answer, whatever else it found", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    // Past the per-file window and unproven: a problem, but not a rejection
    // — the manifest check itself never ran.
    const dir = pluginFixture(home, vendoredPage(350_000))
    const bin = fakeCurl(home, "", true)
    const run = (args: string[]) =>
      Bun.spawn(["sh", script, "validate", dir, ...args], {
        env: {
          ...process.env,
          HOME: home,
          OPEN_BOT_LLM_TOKEN: "test",
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          CURL_ARGS: join(home, "curl.args"),
          CURL_BODY: join(home, "curl.body"),
        },
        stdout: "pipe",
        stderr: "pipe",
      })
    const proc = run([])
    const [stdout, , code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(code).toBe(1)
    const lines = stdout.trimEnd().split("\n")
    const last = lines[lines.length - 1] ?? ""
    expect(last).toMatch(
      /^unverified: the control plane did not answer the manifest check — the local checks ran, the manifest itself is unverified; retry when the control plane is reachable$/,
    )
    expect(stdout).not.toMatch(/^rejected for publish/m)
    // The window warning is still listed above it, and the file was counted.
    expect(stdout).toContain('"vendor/katex.mjs" is 350000 chars')
    expect(stdout).toMatch(/payload total \(2 files\)\s+350019/)
    const asJson = run(["--json"])
    const [jsonOut, , jsonCode] = await Promise.all([
      new Response(asJson.stdout).text(),
      new Response(asJson.stderr).text(),
      asJson.exited,
    ])
    expect(jsonCode).toBe(1)
    const doc = JSON.parse(jsonOut)
    expect(doc.verdict).toBe("unverified")
    expect(doc.outcome).toMatch(
      /^unverified: the control plane did not answer the manifest check/,
    )
    // errors[0] is the reason, as everywhere.
    expect(doc.errors[0]).toMatch(/^the control plane did not answer/)
    expect(doc.reason).toMatch(/^the control plane did not answer/)
    expect(doc.errors).toHaveLength(1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate keeps the unverified outcome when the control plane does not answer, counting the vendored file", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    const dir = pluginFixture(home, vendoredPage("export const katex = {}\n"))
    const bin = fakeCurl(home, "", true)
    const proc = Bun.spawn(["sh", script, "validate", dir], {
      env: {
        ...process.env,
        HOME: home,
        OPEN_BOT_LLM_TOKEN: "test",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        CURL_ARGS: join(home, "curl.args"),
        CURL_BODY: join(home, "curl.body"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, , code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(code).toBe(1)
    const last = stdout.trimEnd().split("\n").pop() ?? ""
    expect(last).toMatch(
      /^unverified: the control plane did not answer the manifest check/,
    )
    // Unproven is not exempt: the file counts, and the warning says why.
    expect(stdout).toContain(
      'warning: files[] "vendor/katex.mjs" declares vendored katex@0.19.1 dist/katex.mjs, which was not proved (the control plane gave no answer to prove it with) — the publish counts this file against the security-review windows',
    )
    expect(stdout).toMatch(/payload total \(2 files\)/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate sends no vendored list when no file declares one, and counts a declared file against the total window", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-validate-"))
  try {
    // Nothing declared: the request is the one it always was.
    const plain = pluginFixture(home, TINY_PAGE)
    await runValidate(home, plain, ["--json"])
    const sent = JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))
    expect("vendored" in sent).toBe(false)
    const plainDoc = JSON.parse(
      (await runValidate(home, plain, ["--json"])).stdout,
    )
    expect(plainDoc.budget.vendored).toEqual([])

    // A proof that holds takes the file out of the total too; one that
    // does not leaves it there. Each file fits the per-file window; only
    // the three together break the total.
    const pages: FixtureFile[] = [
      {
        name: "katex.mjs",
        source: "vendor/katex.mjs",
        vendored: KATEX,
        body: 180_000,
      },
      payload("big.js", "y".repeat(180_000)),
      payload("mid.js", "z".repeat(180_000)),
    ]
    const dir = pluginFixture(home, pages)
    const verified = JSON.stringify({
      ok: true,
      permissions: [],
      vendored: [
        { ...KATEX, state: "verified", sha256: sha256("x".repeat(180_000)) },
      ],
    })
    const exempt = await runValidate(home, dir, [], {}, verified)
    expect(exempt.code).toBe(0)
    expect(exempt.last).toBe("valid")
    expect(exempt.stdout).toMatch(
      /payload total \(2 files\)\s+360000\s+\/ 500000\s+140000/,
    )
    const counted = await runValidate(home, dir)
    expect(counted.code).toBe(0)
    expect(counted.last).toBe("valid with warnings")
    expect(counted.stdout).toContain(
      'warning: payload files total 540000 chars (past the 500000-char automated security-review window) — publish will list this version as unreviewed so users are warned and install at their own risk; trim or vendor payloads to get full automated review (declares vendored katex@0.19.1 dist/katex.mjs, which was not proved: this control plane does not verify vendored files (no "vendored" in its answer) — update it, then validate again)',
    )
    expect(counted.stdout).toMatch(
      /payload total \(3 files\)\s+540000\s+\/ 500000\s+over by 40000/,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin doctor proves no vendored declaration: a declared file counts, and the warning says where it is proved", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-doctor-"))
  try {
    flakyRawCurl(home, true)
    const bin = join(home, "bin")
    writeFileSync(
      join(bin, "gh"),
      '#!/bin/sh\n[ "$1" = api ] && echo shpaw415/price-scout\n',
    )
    chmodSync(join(bin, "gh"), 0o755)
    writeFileSync(
      join(bin, "git"),
      "#!/bin/sh\necho 'abc123\trefs/tags/v0.1.0'\n",
    )
    chmodSync(join(bin, "git"), 0o755)
    const dir = pluginFixture(home, vendoredPage("export const katex = {}\n"))
    const result = await run(home, ["doctor", dir], bin)
    expect(result.stdout).toContain(
      'warning: files[] "vendor/katex.mjs" declares vendored katex@0.19.1 dist/katex.mjs, which was not proved (doctor does not prove it; ob-plugin validate does) — the publish counts this file against the security-review windows',
    )
    expect(result.stdout).toMatch(
      /vendor\/katex\.mjs\s+24\s+\/ 250000\s+\d+\n\s+counted\s+\(declared vendored katex@0\.19\.1 dist\/katex\.mjs — not verified: doctor does not prove it; ob-plugin validate does\)/,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin validate --json carries the same budget as numbers", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-budget-"))
  try {
    const dir = pluginFixture(home, budgetPage(2500), DASHBOARD)
    const result = await runValidate(home, dir, ["--json"])
    expect(result.code).toBe(0)
    const budget = JSON.parse(result.stdout).budget
    expect(budget).toMatchObject({
      perFileWindowChars: 250_000,
      totalWindowChars: 500_000,
      manifestWindowChars: 250_000,
      uiBundleCapBytes: 33_554_432,
      headroomWarnPercent: 80,
    })
    const byName = Object.fromEntries(
      (
        budget.files as {
          source: string
          chars: number
          bytes: number
          counted: boolean
          state: string
        }[]
      ).map((file) => [file.source, file]),
    )
    expect(byName["server/styles.css"]).toMatchObject({
      chars: 2500,
      bytes: 2500,
      counted: true,
      state: "ok",
    })
    expect(byName["server/app.ts"]).toMatchObject({
      chars: APP_TS_CHARS,
      bytes: APP_TS_BYTES,
    })
    expect(budget.totalChars).toBe(
      budget.files
        .filter((f: { counted: boolean }) => f.counted)
        .reduce((n: number, f: { chars: number }) => n + f.chars, 0),
    )
    expect(typeof budget.manifestChars).toBe("number")
    expect(budget.uiEntry).toBe("server/index.html")
    expect(typeof budget.uiBundleBytes).toBe("number")
    // Text-only output never leaks into the JSON document.
    expect(result.stdout.trim().startsWith("{")).toBe(true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin doctor prints the size budget and treats an oversize payload as a problem", async () => {
  // in-window: budget printed, still ready
  const ok = mkdtempSync(join(tmpdir(), "ob-plugin-budget-"))
  try {
    flakyRawCurl(ok, true)
    const bin = join(ok, "bin")
    writeFileSync(
      join(bin, "gh"),
      '#!/bin/sh\n[ "$1" = api ] && echo shpaw415/price-scout\n',
    )
    chmodSync(join(bin, "gh"), 0o755)
    writeFileSync(
      join(bin, "git"),
      "#!/bin/sh\necho 'abc123\trefs/tags/v0.1.0'\n",
    )
    chmodSync(join(bin, "git"), 0o755)
    const dir = pluginFixture(ok, budgetPage(1200), DASHBOARD)
    writeFileSync(join(dir, "CONFIG.md"), "# price-scout config guide\n")
    const result = await run(ok, ["doctor", dir], bin)
    expect(result.code).toBe(0)
    const out = result.stdout
    expect(
      out.indexOf(
        "size budget — declared files[] sources measured on disk, before any build",
      ),
    ).toBeGreaterThanOrEqual(0)
    expect(out).toMatch(/server\/styles\.css\s+1200\s+\/ 250000\s+248800/)
    expect(out).toMatch(/payload total \(4 files\)/)
    expect(out).toMatch(
      /ui bundle \(built from server\/index\.html\)\s+-\s+33554432 bytes/,
    )
    expect(out).toMatch(
      /ui build: ok — bundle \d+ bytes of 33554432 \(headroom \d+\)/,
    )
    expect(out).toContain("ready: ob-plugin publish")
    expect(out).not.toContain("manifest: valid")
    expect(out).toContain("manifest: ok")
  } finally {
    rmSync(ok, { recursive: true, force: true })
  }
  // oversize: budget printed with unreviewed warning (still passes payload scan; repo/tag fail here)
  const over = mkdtempSync(join(tmpdir(), "ob-plugin-budget-"))
  try {
    flakyRawCurl(over, true)
    const bin = join(over, "bin")
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n")
    chmodSync(join(bin, "gh"), 0o755)
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(bin, "git"), 0o755)
    const dir = pluginFixture(over, budgetPage(250_001))
    const result = await run(over, ["doctor", dir], bin)
    expect(result.code).toBe(1)
    expect(result.stdout).toMatch(
      /server\/styles\.css\s+250001\s+\/ 250000\s+over by 1/,
    )
    expect(result.stdout).toContain(
      'warning: payload file "server/styles.css" is 250001 chars',
    )
    expect(result.stdout).toMatch(/^not ready: \d+ problem\(s\)/m)
    expect(result.stdout).not.toContain("ready: ob-plugin publish")
  } finally {
    rmSync(over, { recursive: true, force: true })
  }
})

test("ob-plugin publish stops with a clear message when no marketplace is configured", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-publish-"))
  try {
    const bin = fakeCurl(
      home,
      '{"error":"the plugin marketplace is not configured on this instance"}',
    )
    const dir = join(home, "plugins-create/price-scout")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "open-bot.plugin.json"),
      JSON.stringify({
        id: "price-scout",
        version: "0.1.0",
        repo: "shpaw415/price-scout",
      }),
    )
    const result = await run(home, ["publish", dir, "--yes"], bin)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("no marketplace configured")
    expect(result.stderr).toContain("install --path")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// Review payloads the control plane relays from the marketplace. A transient
// failure (model call, empty or token-starved reply) is reported through
// security.retry while the queue retries it and again once it is terminal.
const REVIEW_BASE = {
  pluginId: "price-scout",
  version: "0.1.0",
  pluginStatus: "pending",
  enqueuedAt: 1,
}
const EXHAUSTED_DETAIL = {
  pass: "security",
  stage: "parse",
  reason: "exhausted",
  finishReason: "length",
  contentChars: 8192,
}
const SECURITY_QUIET = {
  severity: null,
  findings: [],
  issueUrl: null,
  artifactKey: null,
  artifactSha256: null,
}
const REVIEW_RETRYING = JSON.stringify({
  ...REVIEW_BASE,
  status: "running",
  analyzedAt: null,
  security: {
    ...SECURITY_QUIET,
    status: "running",
    error: null,
    retry: { ...EXHAUSTED_DETAIL, attempt: 1, final: false, maxAttempts: 3 },
  },
})
const REVIEW_TERMINAL = JSON.stringify({
  ...REVIEW_BASE,
  status: "error",
  analyzedAt: 2,
  security: {
    ...SECURITY_QUIET,
    status: "error",
    error: JSON.stringify({ ...EXHAUSTED_DETAIL, attempt: 3 }),
    retry: { ...EXHAUSTED_DETAIL, attempt: 3, final: true, maxAttempts: 3 },
  },
})
const REVIEW_PASSED = JSON.stringify({
  ...REVIEW_BASE,
  status: "pass",
  pluginStatus: "approved",
  analyzedAt: 3,
  security: {
    ...SECURITY_QUIET,
    status: "pass",
    error: null,
    retry: null,
  },
})
const REVIEW_PLAIN_ERROR = JSON.stringify({
  ...REVIEW_BASE,
  status: "error",
  analyzedAt: 4,
  security: {
    ...SECURITY_QUIET,
    status: "error",
    error: "release tarball could not be fetched for payload review",
    retry: null,
  },
})

test("ob-plugin review says when the marketplace is retrying the review", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-review-"))
  try {
    const bin = fakeCurl(home, REVIEW_RETRYING)
    const result = await run(
      home,
      ["review", "price-scout", "--version", "0.1.0"],
      bin,
    )
    expect(result.code).toBe(3)
    expect(result.stderr.trim().split("\n")).toEqual([
      "ob-plugin: review attempt 1 of 3 failed transiently — security pass: the model exhausted its token budget before a verdict — the marketplace retries it automatically; poll again with: ob-plugin review price-scout --version 0.1.0",
    ])
    expect(JSON.parse(result.stdout).security.retry.attempt).toBe(1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin review names a registry outage, not a model failure, when that is what is being retried", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-review-"))
  try {
    const detail = {
      pass: "security",
      stage: "call",
      finishReason: null,
      contentChars: 0,
      reason: "registry",
    }
    const bin = fakeCurl(
      home,
      JSON.stringify({
        ...REVIEW_BASE,
        status: "running",
        analyzedAt: null,
        security: {
          ...SECURITY_QUIET,
          status: "running",
          error: JSON.stringify({ ...detail, attempt: 2 }),
          retry: { ...detail, attempt: 2, final: false, maxAttempts: 3 },
        },
      }),
    )
    const result = await run(
      home,
      ["review", "price-scout", "--version", "0.1.0"],
      bin,
    )
    expect(result.code).toBe(3)
    expect(result.stderr.trim().split("\n")).toEqual([
      "ob-plugin: review attempt 2 of 3 failed transiently — the npm registry could not be reached to verify a declared vendored file — the marketplace retries it automatically; poll again with: ob-plugin review price-scout --version 0.1.0",
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin review identifies a temporary tag fetch failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-review-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        ...REVIEW_BASE,
        status: "running",
        analyzedAt: null,
        security: {
          ...SECURITY_QUIET,
          status: "running",
          retry: {
            pass: "security",
            stage: "call",
            reason: "tag",
            attempt: 1,
            final: false,
            maxAttempts: 3,
          },
        },
      }),
    )
    const result = await run(
      home,
      ["review", "price-scout", "--version", "0.1.0"],
      bin,
    )
    expect(result.code).toBe(3)
    expect(result.stderr).toContain(
      "the release tag could not be fetched from GitHub",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin review names a registry outage on the last attempt too", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-review-"))
  try {
    const detail = {
      pass: "security",
      stage: "call",
      finishReason: null,
      contentChars: 0,
      reason: "registry",
    }
    const bin = fakeCurl(
      home,
      JSON.stringify({
        ...REVIEW_BASE,
        status: "error",
        analyzedAt: 3,
        security: {
          ...SECURITY_QUIET,
          status: "error",
          error: JSON.stringify({ ...detail, attempt: 3 }),
          retry: { ...detail, attempt: 3, final: true, maxAttempts: 3 },
        },
      }),
    )
    const result = await run(
      home,
      ["review", "price-scout", "--version", "0.1.0"],
      bin,
    )
    expect(result.code).toBe(1)
    expect(result.stderr.trim().split("\n")).toEqual([
      "ob-plugin: security review failed after 3 attempt(s) — the npm registry could not be reached to verify a declared vendored file — republish to run the review again",
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin review names a terminal transient failure in one line", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-review-"))
  try {
    const bin = fakeCurl(home, REVIEW_TERMINAL)
    const result = await run(
      home,
      ["review", "price-scout", "--version", "0.1.0"],
      bin,
    )
    expect(result.code).toBe(1)
    expect(result.stderr.trim().split("\n")).toEqual([
      "ob-plugin: security review failed after 3 attempt(s) — security pass: the model exhausted its token budget before a verdict (finish_reason=length) — payloads beyond the review window publish as unreviewed (users are warned). For a reviewed publish, stay within 250,000 characters per file, 500,000 total and 250,000 for the manifest, then republish a new version",
    ])
    // The structured detail still rides the JSON for scripts.
    expect(JSON.parse(JSON.parse(result.stdout).security.error)).toEqual({
      ...EXHAUSTED_DETAIL,
      attempt: 3,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// The reviewer itself being down (capacity, a timeout) says nothing about the
// plugin, and the marketplace replays the review on a schedule: the CLI says
// so, and when.
function unavailableReview(detail: Record<string, unknown>, final = false) {
  const security = {
    ...SECURITY_QUIET,
    status: final ? "error" : "running",
    error: final ? JSON.stringify(detail) : null,
    retry: { ...detail, final },
  }
  return JSON.stringify({
    ...REVIEW_BASE,
    status: security.status,
    analyzedAt: final ? 3 : null,
    security,
  })
}
const OVERLOADED_DETAIL = {
  pass: "review",
  stage: "call",
  reason: "overloaded",
  finishReason: null,
  contentChars: 0,
  cause: "3040: Capacity temporarily exceeded",
  maxAttempts: 6,
}

test("ob-plugin review says the reviewer is temporarily unavailable and when the next attempt is", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-review-"))
  try {
    const cases: [number | undefined, string][] = [
      [60, ", next attempt in 1 min"],
      [900, ", next attempt in 15 min"],
      [3600, ", next attempt in 1 h"],
      [undefined, ""],
    ]
    for (const [seconds, wait] of cases) {
      const bin = fakeCurl(
        home,
        unavailableReview({
          ...OVERLOADED_DETAIL,
          attempt: 2,
          retryAfterSeconds: seconds ?? null,
        }),
      )
      const result = await run(
        home,
        ["review", "price-scout", "--version", "0.1.0"],
        bin,
      )
      expect(result.code).toBe(3)
      expect(result.stderr.trim().split("\n")).toEqual([
        `ob-plugin: reviewer temporarily unavailable — retried automatically${wait} (attempt 2 of 6 — the model service was overloaded [3040: Capacity temporarily exceeded]); poll again with: ob-plugin review price-scout --version 0.1.0`,
      ])
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin review names each kind of reviewer outage and keeps the failure line for the last attempt", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-review-"))
  try {
    for (const [reason, text] of [
      ["timeout", "the model call timed out"],
      ["upstream", "the model service could not be reached"],
      ["exception", "the model call raised an error"],
    ]) {
      const bin = fakeCurl(
        home,
        unavailableReview({
          ...OVERLOADED_DETAIL,
          cause: undefined,
          reason,
          attempt: 1,
          retryAfterSeconds: 60,
        }),
      )
      const result = await run(
        home,
        ["review", "price-scout", "--version", "0.1.0"],
        bin,
      )
      expect(result.stderr).toContain(
        `reviewer temporarily unavailable — retried automatically, next attempt in 1 min (attempt 1 of 6 — ${text}); poll`,
      )
    }
    // Nothing is retried after the last attempt: that is a failure line.
    const bin = fakeCurl(
      home,
      unavailableReview(
        { ...OVERLOADED_DETAIL, attempt: 6, retryAfterSeconds: null },
        true,
      ),
    )
    const result = await run(
      home,
      ["review", "price-scout", "--version", "0.1.0"],
      bin,
    )
    expect(result.code).toBe(1)
    expect(result.stderr.trim().split("\n")).toEqual([
      "ob-plugin: security review failed after 6 attempt(s) — review: the model service was overloaded — republish to run the review again",
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin publish says the reviewer is unavailable once per attempt instead of a failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-publish-"))
  try {
    const down = unavailableReview({
      ...OVERLOADED_DETAIL,
      attempt: 1,
      retryAfterSeconds: 60,
    })
    const { result } = await runPublish(home, [down, down, REVIEW_PASSED])
    expect(result.code).toBe(0)
    expect(result.stderr.trim().split("\n")).toEqual([
      "ob-plugin: waiting for security review...",
      "ob-plugin: reviewer temporarily unavailable — retried automatically, next attempt in 1 min (attempt 1 of 6 — the model service was overloaded [3040: Capacity temporarily exceeded]); poll again with: ob-plugin review price-scout --version 0.1.0",
      "ob-plugin: security review passed — v0.1.0 is approved on the marketplace",
    ])
    expect(result.stderr).not.toContain("failed transiently")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin review keeps its output for a plain error verdict", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-review-"))
  try {
    const bin = fakeCurl(home, REVIEW_PLAIN_ERROR)
    const result = await run(
      home,
      ["review", "price-scout", "--version", "0.1.0"],
      bin,
    )
    expect(result.code).toBe(1)
    expect(result.stderr).toBe("")
    expect(JSON.parse(result.stdout).security.error).toBe(
      "release tarball could not be fetched for payload review",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

const PUBLISH_QUEUED = JSON.stringify({
  ok: true,
  pluginId: "price-scout",
  version: "0.1.0",
  marketplace: {
    ok: true,
    status: "pending",
    security: { ...SECURITY_QUIET, status: "queued", error: null, retry: null },
    review: { pluginId: "price-scout", version: "0.1.0", status: "queued" },
  },
  guardCronId: null,
  review: { poll: "/api/plugins/review?id=price-scout&version=0.1.0" },
})

// Routes curl by URL and answers each review poll from a queue, so a publish
// can be seen retrying before it lands. gh is "unauthenticated" and sleep is
// a no-op so the poll loop never waits.
function publishCurl(
  home: string,
  polls: string[],
  publishResponse = PUBLISH_QUEUED,
  validateResponse = "",
  approval = JSON.stringify({ approved: true, revision: "a".repeat(64) }),
) {
  const quote = (text: string) => text.replace(/'/g, `'\\''`)
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
url=""
for arg in "$@"; do url="$arg"; done
echo "$url" >> "$HOME/curl.urls"
case "$url" in
  *raw.githubusercontent.com*) exit 0 ;;
  */api/plugins/market) printf '%s\\n' '{"plugins":[]}' ;;
  */api/plugins/council) printf '%s\\n' '${quote(approval)}' ;;
  */api/plugins/validate) printf '%s\\n' '${quote(validateResponse)}' ;;
  */api/plugins/publish) printf '%s\\n' '${quote(publishResponse)}' ;;
  */api/plugins/review*)
    n=$(cat "$HOME/review.polls" 2>/dev/null || echo 0)
    n=$((n + 1))
    echo "$n" > "$HOME/review.polls"
    case "$n" in
    ${polls
      .map((poll, index) => `${index + 1}) printf '%s\\n' '${quote(poll)}' ;;`)
      .join("\n    ")}
    *) printf '%s\\n' '${quote(polls[polls.length - 1] ?? "")}' ;;
    esac
    ;;
esac
`,
  )
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n")
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n")
  for (const name of ["curl", "gh", "sleep"]) chmodSync(join(bin, name), 0o755)
  return bin
}

function publishFixture(home: string) {
  const dir = join(home, "plugins-create/price-scout")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "open-bot.plugin.json"),
    JSON.stringify({
      id: "price-scout",
      version: "0.1.0",
      repo: "shpaw415/price-scout",
    }),
  )
  return dir
}

async function runPublish(
  home: string,
  polls: string[],
  publishResponse = PUBLISH_QUEUED,
) {
  const bin = publishCurl(home, polls, publishResponse)
  const dir = publishFixture(home)
  const result = await run(home, ["publish", dir, "--yes"], bin)
  // stdout is the pretty-printed summary followed by a plain-text line.
  const summary = JSON.parse(
    result.stdout.slice(0, result.stdout.indexOf("guard cron")),
  )
  return { result, summary }
}

test("an unapproved dev publish stops before git, even with --yes", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-review-"))
  try {
    const bin = publishCurl(
      home,
      [],
      PUBLISH_QUEUED,
      '{"ok":true}',
      '{"approved":false}',
    )
    const dir = publishFixture(home)
    mkdirSync(join(dir, ".git"))
    writeFileSync(
      join(dir, "open-bot.plugin.json"),
      JSON.stringify({
        id: "price-scout",
        repo: "example/price-scout",
        version: "beta-1",
      }),
    )
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 0\n")
    writeFileSync(
      join(bin, "git"),
      '#!/bin/sh\ntouch "$HOME/git-called"\nexit 1\n',
      { mode: 0o755 },
    )
    const result = await run(home, ["publish", dir, "--dev", "--yes"], bin)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("no verified council approval")
    expect(existsSync(join(home, "git-called"))).toBe(false)
    expect(readFileSync(join(home, "curl.urls"), "utf8")).not.toContain(
      "/api/plugins/publish",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin publish refuses a manifest the control plane rejects before touching git", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-publish-"))
  try {
    const bin = publishCurl(
      home,
      [],
      PUBLISH_QUEUED,
      JSON.stringify({
        ok: false,
        issues: [
          {
            path: "tool",
            message:
              'unknown field "tool" — the manifest has no field with this name here; did you mean "tools"?',
          },
        ],
      }),
    )
    const dir = publishFixture(home)
    const result = await run(home, ["publish", dir, "--yes"], bin)
    expect(result.code).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain(
      "nothing was committed, tagged, or published",
    )
    expect(result.stderr).toContain(
      'tool: unknown field "tool" — the manifest has no field with this name here; did you mean "tools"?',
    )
    // The pre-check ran and the publish itself was never requested.
    const urls = readFileSync(join(home, "curl.urls"), "utf8")
      .trim()
      .split("\n")
    expect(urls).toHaveLength(2)
    expect(urls[1]).toMatch(/\/api\/plugins\/validate$/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin publish names a review that failed inline without a queue", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-publish-"))
  try {
    // Loopback marketplaces review inside the publish request: the terminal
    // transient failure is already in the response, so the poll path the
    // body still carries is never taken.
    const queued = JSON.parse(PUBLISH_QUEUED) as Record<string, unknown>
    const inline = JSON.stringify({
      ...queued,
      marketplace: {
        ...(queued.marketplace as Record<string, unknown>),
        security: (JSON.parse(REVIEW_TERMINAL) as { security: unknown })
          .security,
        review: { pluginId: "price-scout", version: "0.1.0", status: "error" },
      },
    })
    const { result } = await runPublish(home, [], inline)
    // A publish whose review errored is a failure, not a success with a note
    // (#314): exit 1, no "published" line, and the way to run the review again.
    expect(result.code).toBe(1)
    expect(result.stdout).not.toContain("published tag")
    expect(result.stderr).not.toContain("waiting for security review")
    expect(result.stderr).toContain(
      "ob-plugin: security review failed after 3 attempt(s) — security pass: the model exhausted its token budget",
    )
    expect(result.stderr).toContain(
      "payloads beyond the review window publish as unreviewed",
    )
    expect(result.stderr).toContain(
      "250,000 characters per file, 500,000 total and 250,000 for the manifest",
    )
    expect(result.stderr).toContain(
      `a publish is what runs the review again — fix what it reported first, then: ob-plugin publish ${join(home, "plugins-create/price-scout")}`,
    )
    // The same failure on a dev publish names the dev form of the command.
    const devBin = publishCurl(home, [], inline)
    writeFileSync(join(devBin, "gh"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(devBin, "gh"), 0o755)
    // --dev stages a dev tag: the manifest has to carry one.
    const devDir = join(home, "plugins-create/price-scout-dev")
    mkdirSync(devDir, { recursive: true })
    writeFileSync(
      join(devDir, "open-bot.plugin.json"),
      JSON.stringify({
        id: "price-scout",
        version: "beta-1",
        repo: "shpaw415/price-scout",
      }),
    )
    const dev = await run(home, ["publish", devDir, "--dev"], devBin)
    expect(dev.code).toBe(1)
    expect(dev.stderr).toContain(
      `a publish is what runs the review again — fix what it reported first, then: ob-plugin publish ${devDir} --dev`,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin publish names a retried review once per attempt and its terminal failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-publish-"))
  try {
    // Polled twice while retrying, then the last attempt gives up.
    const { result, summary } = await runPublish(home, [
      REVIEW_RETRYING,
      REVIEW_RETRYING,
      REVIEW_TERMINAL,
    ])
    expect(result.code).toBe(1)
    expect(result.stdout).not.toContain("published tag")
    expect(
      result.stderr.match(/review attempt 1 of 3 failed transiently/g),
    ).toHaveLength(1)
    expect(result.stderr).toContain("the marketplace retries it automatically")
    expect(result.stderr).toContain(
      "security review failed after 3 attempt(s) — security pass: the model exhausted its token budget",
    )
    // The raw JSON detail is not echoed as an error message.
    expect(result.stderr).not.toContain("security review error:")
    expect(summary.marketplace.security.status).toBe("error")
    expect(summary.marketplace.security.retry.final).toBe(true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin publish stays quiet once a retried review passes", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-publish-"))
  try {
    const { result, summary } = await runPublish(home, [
      REVIEW_RETRYING,
      REVIEW_PASSED,
    ])
    expect(result.code).toBe(0)
    // The pre-existing waiting line, then the retry note once, then the
    // verdict — and no error line for a review that landed.
    expect(result.stderr.trim().split("\n")).toEqual([
      "ob-plugin: waiting for security review...",
      "ob-plugin: review attempt 1 of 3 failed transiently — security pass: the model exhausted its token budget before a verdict — the marketplace retries it automatically; poll again with: ob-plugin review price-scout --version 0.1.0",
      "ob-plugin: security review passed — v0.1.0 is approved on the marketplace",
    ])
    expect(summary.marketplace.security.status).toBe("pass")
    expect(summary.marketplace.status).toBe("approved")
    expect(summary.reviewVerdict).toBe("pass")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin publish keeps its error line for a non-transient review failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-publish-"))
  try {
    const { result } = await runPublish(home, [REVIEW_PLAIN_ERROR])
    expect(result.code).toBe(1)
    expect(result.stdout).not.toContain("published tag")
    expect(result.stderr).not.toContain("attempt")
    expect(result.stderr).toContain(
      "ob-plugin: security review error: release tarball could not be fetched for payload review",
    )
    // Not a transient failure: nothing says the marketplace retries it.
    expect(result.stderr).not.toContain("retries it automatically")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin publish exits 3 while the review is still running when its wait runs out (#314)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-publish-"))
  try {
    const bin = publishCurl(home, [REVIEW_RETRYING])
    const dir = publishFixture(home)
    // `date` jumps 1000 s per call, so the 8-minute deadline passes after
    // the first poll instead of after eight real minutes.
    writeFileSync(
      join(bin, "date"),
      `#!/bin/sh
n=$(cat "$HOME/date.calls" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$HOME/date.calls"
echo $((1700000000 + n * 1000))
`,
    )
    chmodSync(join(bin, "date"), 0o755)
    const result = await run(home, ["publish", dir, "--yes"], bin)
    expect(result.code).toBe(3)
    expect(result.stdout).not.toContain("published tag")
    expect(result.stdout).toContain("guard cron")
    expect(
      JSON.parse(result.stdout.slice(0, result.stdout.indexOf("guard cron")))
        .reviewVerdict,
    ).toBe("running")
    expect(result.stderr).toContain(
      "ob-plugin: publish submitted — the security review is still running; v0.1.0 cannot be installed until it passes (exit 3 = waitable, not failed)",
    )
    expect(result.stderr).toContain(
      "poll it with: ob-plugin review price-scout --version 0.1.0",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin publish exits 1 when the review rejects the version", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-publish-"))
  try {
    const passed = JSON.parse(REVIEW_PASSED) as {
      status: string
      security: Record<string, unknown>
    }
    const { result } = await runPublish(home, [
      JSON.stringify({
        ...passed,
        status: "concern",
        security: { ...passed.security, status: "concern" },
      }),
    ])
    expect(result.code).toBe(1)
    expect(result.stdout).not.toContain("published tag")
    expect(result.stderr).toContain(
      "ob-plugin: the security review rejected v0.1.0 — fix its findings and publish a new version; the findings: ob-plugin review price-scout --version 0.1.0",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin publish keeps its success line when the marketplace reports no review", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-publish-"))
  try {
    const queued = JSON.parse(PUBLISH_QUEUED) as Record<string, unknown>
    const bare = JSON.stringify({
      ...queued,
      marketplace: { ok: true, status: "pending" },
      review: {},
    })
    const { result } = await runPublish(home, [], bare)
    expect(result.code).toBe(0)
    expect(result.stderr).toContain(
      "the marketplace did not report a security review for this publish",
    )
    expect(result.stderr).not.toContain("cannot be installed")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin install prints the next steps of a review refusal (#314)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-install-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        error:
          "version 0.3.0 has not passed the marketplace security review (status: error)",
        code: "security_review_not_passed",
        reviewStatus: "error",
        next: [
          "ob-plugin publish <dir>: a publish is what runs the review again — fix what the review reported first",
          "ob-plugin review totp-vault --version 0.3.0 — the review's status and findings",
        ],
      }),
    )
    const result = await run(home, ["install", "totp-vault", "--yes"], bin)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      "ob-plugin: version 0.3.0 has not passed the marketplace security review (status: error)",
    )
    expect(result.stderr).toContain(
      "  ob-plugin publish <dir>: a publish is what runs the review again — fix what the review reported first",
    )
    expect(result.stderr).toContain(
      "  ob-plugin review totp-vault --version 0.3.0 — the review's status and findings",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin info lists each version's review state (#314)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-info-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        plugin: {
          id: "totp-vault",
          name: "TOTP Vault",
          version: "0.3.0",
          status: "pending",
          description: "Codes.",
          author: "someone",
          repo: "someone/totp-vault",
          category: "utilities",
          tags: [],
          downloads: 12,
        },
        manifest: { id: "totp-vault", version: "0.3.0" },
        security: { status: "error" },
        versions: [
          { version: "0.2.0", securityStatus: "pass" },
          { version: "0.3.0", securityStatus: "error" },
        ],
      }),
    )
    const result = await run(home, ["info", "totp-vault"], bin)
    expect(result.code).toBe(0)
    const info = JSON.parse(result.stdout)
    expect(info.versions).toEqual(["0.2.0", "0.3.0"])
    expect(info.review).toEqual({
      latest: "error",
      versions: [
        { version: "0.2.0", status: "pass" },
        { version: "0.3.0", status: "error" },
      ],
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin guard status accepts a top-level JSON cron array", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-guard-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify([
        {
          id: "j1",
          name: "plugin:price-scout:guard",
          enabled: true,
          runCount: 3,
          nextRunAt: 1760000000000,
        },
      ]),
    )
    const result = await run(home, ["guard", "status", "price-scout"], bin)
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout).toContain(
      "guard: plugin:price-scout:guard [j1] enabled, runs=3",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin doctor privacy scan skips lockfiles, versioned specs, and test fixtures", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-privacy-"))
  try {
    flakyRawCurl(home, true)
    const bin = join(home, "bin")
    writeFileSync(
      join(bin, "gh"),
      '#!/bin/sh\n[ "$1" = api ] && echo shpaw415/price-scout\n',
    )
    chmodSync(join(bin, "gh"), 0o755)
    writeFileSync(
      join(bin, "git"),
      "#!/bin/sh\necho 'abc123\trefs/tags/v0.1.0'\n",
    )
    chmodSync(join(bin, "git"), 0o755)
    const dir = doctorFixture(home)
    // Lockfile: versioned specs + sha512 integrity digests.
    writeFileSync(
      join(dir, "bun.lock"),
      [
        '    "lodash": ["lodash@4.17.21", "", {}, "sha512-Ki1vAXU6BQcG92yJ8P3wY5oN7rQ9mZ2aC4eD6fG8hJ0kL2mN4pQ6rS8tU0vW2xY4zA6bC8dE0fG2hI4jK6lM8nP0qRsTuVwXyZ=="],',
        '    "@babel/code-frame": ["@babel/code-frame@8.0.6", "", {}, "sha512-uMHhvmDmwFiLuiozaoRYTZHqMFuu3fem/X9JY78lohAuLoh8LSGGC8JqUzo2cVuBsBxkjMZNk56CE7ock8Xxkw=="],',
      ].join("\n"),
    )
    // A spec + digest outside a lockfile must not warn either.
    mkdirSync(join(dir, "src"), { recursive: true })
    writeFileSync(
      join(dir, "src/deps.ts"),
      [
        'import x from "lodash@4.17.21"',
        'const spec = "@scope/name@1.2.3"',
        'const integrity = "sha512-Ki1vAXU6BQcG92yJ8P3wY5oN7rQ9mZ2aC4eD6fG8hJ0kL2mN4pQ6rS8tU0vW2xY4zA6bC8dE0fG2hI4jK6lM8nP0qRsTuVwXyZ=="',
      ].join("\n"),
    )
    // Fictitious fixture data in the scaffold's own test/fixture files.
    // (Nested so doctor's top-level `ls *.test.ts` does not run bun test.)
    writeFileSync(
      join(dir, "src/app.test.ts"),
      'test("rejects bad email", () => expect(v("bob@not-example.org")).toBe(false))\n',
    )
    mkdirSync(join(dir, "fixtures"), { recursive: true })
    writeFileSync(
      join(dir, "fixtures/rejection.json"),
      '{"email": "fake.user@somedomain.test", "phone": "450-555-1234"}\n',
    )
    const result = await run(home, ["doctor", dir], bin)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("ready: ob-plugin publish")
    expect(result.stdout).not.toContain("possible personal information")
    expect(result.stdout).not.toContain("bun.lock")
    expect(result.stdout).not.toContain("app.test.ts")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin doctor privacy scan still flags real personal contacts", async () => {
  const result = await privacyDoctor({
    "contact.ts": 'export const support = "marie.tremblay@videotron.ca"\n',
  })
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("possible personal information")
  expect(result.stdout).toContain("contact.ts")
  expect(result.stdout).toContain("marie.tremblay@videotron.ca")
})

async function privacyDoctor(files: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-privacy-"))
  try {
    flakyRawCurl(home, true)
    const bin = join(home, "bin")
    writeFileSync(
      join(bin, "gh"),
      '#!/bin/sh\n[ "$1" = api ] && echo shpaw415/price-scout\n',
    )
    chmodSync(join(bin, "gh"), 0o755)
    writeFileSync(
      join(bin, "git"),
      "#!/bin/sh\necho 'abc123\trefs/tags/v0.1.0'\n",
    )
    chmodSync(join(bin, "git"), 0o755)
    const dir = doctorFixture(home)
    mkdirSync(join(dir, "src"), { recursive: true })
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(dir, "src", name), text)
    return await run(home, ["doctor", dir], bin)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test("ob-plugin doctor privacy scan does not read colour triplets as SIN numbers (#397)", async () => {
  const result = await privacyDoctor({
    "theme.css": [
      ":root {",
      "  --surface: 235 242 252;",
      "  --ink: 17 24 39;",
      "  --edge:  203 213 225 ;",
      "}",
      ".card { background: rgb(235 242 252); border-color: rgba(100 116 139 / 0.4); }",
      ".chip { color: hsl(210 40 98); fill: oklch(0.96 0.02 250); }",
      ".wide { color: color(display-p3 235 242 252 / 0.5); }",
      ".mix { background: color-mix(in srgb, rgb(235 242 252) 40%, white); }",
    ].join("\n"),
    "theme.ts": [
      "const surfaceRgb = '235 242 252'",
      "const theme = { inkColor: '17 24 39', edgeRgb: \"203 213 225\" }",
      "el.style.setProperty('--surface', '235 242 252')",
    ].join("\n"),
  })
  expect(result.stdout).not.toContain("possible personal information")
  expect(result.code).toBe(0)
  expect(result.stdout).not.toContain("theme.css")
  expect(result.stdout).not.toContain("theme.ts")
})

test("ob-plugin doctor privacy scan still flags a SIN beside colour syntax (#397)", async () => {
  const result = await privacyDoctor({
    "sin.ts": 'export const holder = "046 454 286"\n',
    "mixed.css": ".a { background: rgb(235 242 252) } /* NAS 046 454 286 */\n",
    "custom.css": "--customer-id: 046 454 286; --phone: 450 555 1234;",
    "phone.css": "--surface: 235 242 252; /* call 450 555 1234 */\n",
  })
  expect(result.stdout).toContain("possible personal information")
  expect(result.stdout).toContain("sin.ts")
  expect(result.stdout).toContain("046 454 286")
  expect(result.stdout).toContain("mixed.css")
  expect(result.stdout).toContain("phone.css")
  expect(result.stdout).toContain("custom.css")
})

test("ob-plugin doctor preserves personal data inside colour calls (#397)", async () => {
  const result = await privacyDoctor({
    "comment.css": ".a { color: rgb(235 242 252 /* NAS 046 454 286 */) }",
    "contact.ts": 'color("marie.tremblay@videotron.ca")',
    "nested.css":
      ".b { color: color-mix(in srgb, rgb(235 242 252), white /* 450 555 1234 */) }",
    "invalid.ts": "rgb(046 454 286)",
  })
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("possible personal information")
  expect(result.stdout).toContain("rgb(235 242 252 /* NAS 046 454 286 */)")
  expect(result.stdout).toContain('color("marie.tremblay@videotron.ca")')
  expect(result.stdout).toContain("450 555 1234")
  expect(result.stdout).toContain("rgb(046 454 286)")
})

test("ob-plugin comments renders millisecond createdAt as a sane UTC date", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-comments-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        comments: [
          {
            id: "c1",
            createdAt: 1760000000000,
            author: "security-bot",
            body: "concern: readable secrets",
          },
        ],
      }),
    )
    const result = await run(home, ["comments", "totp-vault"], bin)
    expect(result.code).toBe(0)
    // 1760000000000 ms is 2025-10-09 — a raw jq todate (seconds) would print
    // year 57718-ish here.
    expect(result.stdout.trim()).toMatch(
      /^2025-10-09T\d{2}:\d{2}:\d{2}Z security-bot: concern: readable secrets$/,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin owner-token prints the owner proof and --rotate posts (#119)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-owner-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        pluginId: "page-pro",
        port: 4742,
        base: "http://127.0.0.1:4742",
        header: "x-open-bot-owner-token",
        ownerToken: "a".repeat(64),
      }),
    )
    const shown = await run(home, ["owner-token", "page-pro"], bin)
    expect(shown.code).toBe(0)
    expect(JSON.parse(shown.stdout)).toEqual({
      pluginId: "page-pro",
      port: 4742,
      base: "http://127.0.0.1:4742",
      header: "x-open-bot-owner-token",
      ownerToken: "a".repeat(64),
    })
    const args = readFileSync(join(home, "curl.args"), "utf8")
    expect(args).toContain("/page/owner-token")
    const rotated = await run(
      home,
      ["owner-token", "page-pro", "--rotate"],
      bin,
    )
    expect(rotated.code).toBe(0)
    const rotateArgs = readFileSync(join(home, "curl.args"), "utf8")
    expect(rotateArgs).toContain("/page/owner-token/rotate")
    expect(rotateArgs).toContain("POST")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin page says when a server is always on or still starting instead of telling the agent to relaunch it", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-page-"))
  try {
    const starting = fakeCurl(
      home,
      JSON.stringify({
        pluginId: "portal-pro",
        enabled: true,
        running: false,
        starting: true,
        alwaysOn: true,
        port: 4742,
        pid: null,
        desktop: "running",
        note: "always-on page server is starting (2s since its spawn) — it answers by itself once it is up",
      }),
    )
    const shown = await run(home, ["page", "portal-pro"], starting)
    expect(shown.code).toBe(0)
    expect(JSON.parse(shown.stdout)).toMatchObject({
      running: false,
      starting: true,
      alwaysOn: true,
      port: 4742,
    })
    expect(shown.stderr).toContain("always-on page server is starting")
    expect(shown.stderr).not.toContain("ob-plugin restart")

    // A lazy server that is not running still hands the agent the relaunch.
    const idle = fakeCurl(
      home,
      JSON.stringify({
        pluginId: "lazy-pro",
        enabled: true,
        running: false,
        starting: false,
        alwaysOn: false,
        port: null,
        pid: null,
        desktop: "running",
      }),
    )
    const quiet = await run(home, ["page", "lazy-pro"], idle)
    expect(quiet.stderr).toContain("ob-plugin restart lazy-pro")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("an install receipt whose always-on server is not up names the reason, not a relaunch", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-always-"))
  try {
    const receipt = (alwaysOn: boolean) =>
      JSON.stringify({
        plugin: {
          pluginId: "portal-pro",
          version: "1.0.0",
          manifest: JSON.stringify({
            id: "portal-pro",
            dashboard: {
              pages: { entry: "server.ts", alwaysOn },
            },
          }),
          page: {
            attempted: true,
            running: false,
            port: null,
            error:
              "desktop is asleep — an always-on page server starts by itself when the desktop is next up",
          },
        },
        operation: { id: "1234567890abcdef", state: "completed" },
      })
    const always = fakeCurl(home, receipt(true))
    const shown = await run(
      home,
      ["install-status", "1234567890abcdef"],
      always,
    )
    expect(shown.code).toBe(0)
    expect(shown.stderr).toContain(
      "warning: page server is not running (desktop is asleep",
    )
    expect(shown.stderr).toContain(
      "always-on: it is started by itself whenever the desktop is up",
    )
    expect(shown.stderr).not.toContain("ob-plugin restart")

    // A lazy server keeps the retry hint.
    const lazy = fakeCurl(home, receipt(false))
    const retried = await run(
      home,
      ["install-status", "1234567890abcdef"],
      lazy,
    )
    expect(retried.stderr).toContain("ob-plugin restart portal-pro to retry")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("council history leads with each verdict and show selects a role (#391)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-council-"))
  try {
    const role = "Good practices"
    const blocker = `high: sync: a.ts, ${"e".repeat(1500)}, impact, fix`
    const report = {
      role,
      status: "changes_requested",
      approved: false,
      verdict: "changes-requested",
      blockers: [blocker],
      recommendations: ["suggestion: align"],
      checked: ["sync"],
      unverified: ["live"],
    }
    const bin = fakeCurl(
      home,
      JSON.stringify({
        summary: [
          { ...report, blockers: 1, recommendations: 1 },
          {
            role: "UI/UX",
            status: "missing",
            verdict: null,
            approved: false,
            reason: "membership_changed",
            blockers: 0,
            recommendations: 0,
          },
        ],
        rounds: [
          { revision: "rev0", reports: [], failures: [
            { role: "Security", status: "invalid_report", reason: "turn_not_done" },
          ] },
          { revision: "rev1", reports: [report] },
        ],
      }),
    )
    const history = await run(home, ["council", "history", home], bin)
    expect(history.code, history.stderr).toBe(0)
    expect(history.stdout).toStartWith("Good practices: changes-requested")
    expect(history.stdout.split("\n")[1]).toContain("membership_changed")
    expect(history.stdout).toContain("[Security] invalid_report · turn_not_done")
    expect(history.stdout).toContain(blocker)
    const receipt = {
      found: true,
      name: "review-demo",
      revision: "rev1",
      reports: [report],
    }
    fakeCurl(home, JSON.stringify(receipt))
    const args = ["council", "show", home]
    const shown = await run(home, [...args, "--role", role], bin)
    expect(shown.code, shown.stderr).toBe(0)
    expect(
      JSON.parse(readFileSync(join(home, "curl.body"), "utf8")),
    ).toMatchObject({
      action: "show",
      role,
      path: home,
    })
    expect(shown.stdout).toContain(blocker)
    expect(shown.stdout).toContain("recommendation: suggestion: align")
    expect(shown.stdout).toContain("unverified: live")
    expect(
      JSON.parse((await run(home, [...args, "--json"], bin)).stdout),
    ).toEqual(receipt)
    expect((await run(home, [...args, "--role"], bin)).code).toBe(2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("council displays the stop reason and finding IDs, including on a failed finish", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-review-progress-"))
  try {
    const progress = {
      corrections: 2, remaining: 4, stalled: 2, stop: "stalled", message: "Stop editing.",
      findings: { added: ["UI/UX/menu"], remaining: [], resolved: ["Security/page"], unjustified: [], truncated: false },
    }
    const receipt = { error: progress.message, code: "review_paused", progress }
    const bin = fakeCurl(home, JSON.stringify(receipt))
    const args = ["council", "finish", home]
    const failed = await run(home, args, bin)
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain("Stop editing.")
    expect(failed.stderr).toContain("remaining 4")
    expect(failed.stderr).toContain("resolved: Security/page")
    const json = await run(home, [...args, "--json"], bin)
    expect(json.code).toBe(1)
    expect(JSON.parse(json.stdout)).toEqual(receipt)
    fakeCurl(home, JSON.stringify({ found: true, name: "review", revision: "abc", reports: [], rounds: [], progress }))
    for (const action of ["history", "show"]) {
      const shown = await run(home, ["council", action, home], bin)
      expect(shown.code, shown.stderr).toBe(0)
      expect(shown.stdout).toContain("Stop editing.")
      expect(shown.stdout).toContain("added: UI/UX/menu")
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("council continue sends a separate request and requires confirmed renewal at the requested scope", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-continue-"))
  try {
    const base = ["council", "continue", home]
    const args = [...base, "--from", "ses_creator"]
    const receipt = {
      revision: "abc", effort: "high", continued: true,
      progress: { continuation: "once", renewed: true, remaining: 6 },
    }
    const bin = fakeCurl(home, JSON.stringify(receipt))
    const env = { OPEN_BOT_SESSION_ID: "ses_creator" }
    const payload = () => JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))
    const body = { action: "continue", path: home, from: "ses_creator", callerSessionId: "ses_creator" }
    const granted = await run(home, args, bin, env)
    expect(granted.code).toBe(0)
    expect(JSON.parse(granted.stdout)).toEqual(receipt)
    expect(payload()).toEqual(body)
    const ongoing = [...args, "--until-done"]
    expect((await run(home, ongoing, bin, env)).code).not.toBe(0)
    receipt.progress.continuation = "until-done"
    fakeCurl(home, JSON.stringify(receipt))
    expect((await run(home, ongoing, bin, env)).code).toBe(0)
    expect(payload()).toEqual({ ...body, untilDone: true })
    fakeCurl(home, JSON.stringify({ error: "Fresh user direction required", code: "review_request_required" }))
    const denied = await run(home, args, bin, env)
    expect(denied.code).toBe(1)
    expect(denied.stderr).toContain("Fresh user direction required")
    for (const invalid of [
      base, [...base, "--from", "--until-done"], [...args, "--from", "other"],
      [...args, "--effort", "minimal"], [...args, "--new-request"], [...args, "--resume"],
      [...ongoing, "--until-done"], ["council", "start", home, "--until-done"],
    ]) expect((await run(home, invalid, bin, env)).code).toBe(2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin council start forwards OPEN_BOT_SESSION_ID and surfaces warnings", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-council-"))
  try {
    const dir = join(home, "plug")
    mkdirSync(dir)
    const bin = fakeCurl(
      home,
      JSON.stringify({
        name: "review-plug-12345678",
        revision: "a".repeat(64),
        members: [
          { role: "Security", sessionId: "m1" },
          { role: "Good practices", sessionId: "m2" },
        ],
        warning: "--from ses_orig did not match the running session (ses_fork)",
      }),
    )
    const result = await run(
      home,
      ["council", "start", dir, "--from", "ses_orig"],
      bin,
      { OPEN_BOT_SESSION_ID: "ses_fork" },
    )
    expect(result.code).toBe(0)
    expect(result.stderr).toContain(
      "did not match the running session (ses_fork)",
    )
    const sent = JSON.parse(readFileSync(join(home, "curl.body"), "utf8"))
    expect(sent).toEqual({
      action: "start",
      path: dir,
      from: "ses_orig",
      callerSessionId: "ses_fork",
    })
    const fresh = ["council", "start", dir, "--new-request", "--from", "ses_orig"]
    expect((await run(home, fresh, bin)).code).toBe(0)
    expect(JSON.parse(readFileSync(join(home, "curl.body"), "utf8")).newRequest).toBe(true)
    expect((await run(home, [...fresh, "--new-request"], bin)).code).toBe(2)
    for (const effort of ["minimal", "medium", "high"]) {
      const args = [
        "council",
        "start",
        dir,
        "--from",
        "ses_orig",
        "--effort",
        effort,
      ]
      expect((await run(home, args, bin)).code).toBe(0)
      expect(
        JSON.parse(readFileSync(join(home, "curl.body"), "utf8")).effort,
      ).toBe(effort)
      expect(
        (await run(home, [...args, "--effort", "minimal"], bin)).code,
      ).toBe(2)
    }
    expect(
      (
        await run(
          home,
          ["council", "start", dir, "--from", "ses_orig", "--effort", "low"],
          bin,
        )
      ).code,
    ).toBe(2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin new scaffold server handles OPTIONS, CORS on all responses, frozen and live modes, and WebSockets (#395)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-cors-"))
  const pageToken = "tok-page-test"
  const ownerToken = "tok-owner-test"

  async function bootScaffold(
    dir: string,
    extraEnv: Record<string, string | undefined>,
  ) {
    // Pick an ephemeral port outside 4740-4759, retrying once if another test
    // grabbed it between probe.stop() and child bind.
    for (let attempt = 0; attempt < 3; attempt++) {
      const probe = Bun.serve({ port: 0, fetch: () => new Response() })
      const port = probe.port
      probe.stop(true)
      const env: Record<string, string | undefined> = {
        ...process.env,
        OPEN_BOT_PAGE_PORT: String(port),
        OPEN_BOT_PAGE_TOKEN: pageToken,
        OPEN_BOT_PAGE_OWNER_TOKEN: ownerToken,
        ...extraEnv,
      }
      if (extraEnv.OPEN_BOT_PAGE_UI === undefined) delete env.OPEN_BOT_PAGE_UI
      const repoPluginServer = join(import.meta.dir, "../packages/plugin-server")
      const hostTsconfig = join(dir, ".host-test-tsconfig.json")
      writeFileSync(
        hostTsconfig,
        JSON.stringify({
          compilerOptions: {
            jsx: "react-jsx",
            paths: { "@open-bot/plugin-server": [repoPluginServer] },
          },
        }),
      )
      const proc = Bun.spawn(
        [
          "bun",
          "--install=disable",
          `--tsconfig-override=${hostTsconfig}`,
          "run",
          join(dir, "server/server.ts"),
        ],
        {
          cwd: dir,
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const base = `http://127.0.0.1:${port}`
      let ready = false
      for (let i = 0; i < 60; i++) {
        if (proc.exitCode !== null) break
        const health = await fetch(`${base}/healthz`).catch(() => null)
        if (health?.ok) {
          expect(health.headers.get("access-control-allow-origin")).toBe("*")
          expect(
            health.headers.get("access-control-allow-credentials"),
          ).toBeNull()
          ready = true
          break
        }
        await Bun.sleep(50)
      }
      if (ready) return { proc, port, base }
      const errText = await new Response(proc.stderr).text().catch(() => "")
      proc.kill()
      await proc.exited
      if (attempt === 2) {
        throw new Error(`scaffold server failed to boot on ${port}: ${errText}`)
      }
    }
    throw new Error("unreachable")
  }

  let proc: ReturnType<typeof Bun.spawn> | null = null
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        project: { id: "p1", path: join(home, "plugins-create/demo-page") },
      }),
    )
    const created = await run(
      home,
      ["new", "demo-page", "--template", "plain"],
      bin,
    )
    expect(created.code).toBe(0)
    const dir = join(home, "plugins-create/demo-page")

    // 1. Frozen mode (OPEN_BOT_PAGE_UI set)
    const frozen = await bootScaffold(dir, {
      OPEN_BOT_PAGE_UI: join(dir, "server/index.html"),
    })
    proc = frozen.proc
    const { base, port } = frozen

    // OPTIONS / must hit fetch() -> 204 (not frozen routes["/"] -> 200 HTML)
    // and always include Vary: Access-Control-Request-Headers.
    const rootPreflight = await fetch(`${base}/`, {
      method: "OPTIONS",
      headers: { origin: "null" },
    })
    expect(rootPreflight.status).toBe(204)
    expect(rootPreflight.headers.get("access-control-allow-origin")).toBe("*")
    expect(rootPreflight.headers.get("access-control-allow-headers")).toBe(
      "content-type",
    )
    expect(rootPreflight.headers.get("vary")).toBe(
      "Access-Control-Request-Headers",
    )

    // POST / must fall through to fetch() and fail closed with 401 + CORS.
    const rootPost = await fetch(`${base}/`, {
      method: "POST",
      headers: { origin: "null" },
    })
    expect(rootPost.status).toBe(401)
    expect(rootPost.headers.get("access-control-allow-origin")).toBe("*")

    // OPTIONS /api/ping filters sensitive headers while keeping safe ones.
    const preflight = await fetch(`${base}/api/ping`, {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-method": "POST",
        "access-control-request-headers":
          "content-type, authorization, x-open-bot-page-token, x-open-bot-thread",
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*")
    expect(preflight.headers.get("access-control-allow-methods")).toContain(
      "OPTIONS",
    )
    expect(preflight.headers.get("access-control-allow-headers")).toBe(
      "content-type, x-open-bot-thread",
    )
    expect(preflight.headers.get("vary")).toBe("Access-Control-Request-Headers")

    const unauth = await fetch(`${base}/api/ping`, {
      headers: { origin: "null" },
    })
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get("access-control-allow-origin")).toBe("*")

    // Page-token-only (/hooks) is refused with 403 on owner-default routes and unknown paths.
    const pubPing = await fetch(`${base}/api/ping`, {
      headers: { origin: "null", "x-open-bot-page-token": pageToken },
    })
    expect(pubPing.status).toBe(403)
    expect(pubPing.headers.get("access-control-allow-origin")).toBe("*")

    const ping = await fetch(`${base}/api/ping`, {
      headers: {
        origin: "null",
        "x-open-bot-page-token": pageToken,
        "x-open-bot-owner-token": ownerToken,
      },
    })
    expect(ping.status).toBe(200)
    expect(ping.headers.get("access-control-allow-origin")).toBe("*")
    expect(ping.headers.get("access-control-allow-headers")).toBeNull()
    expect(typeof ((await ping.json()) as { pong?: unknown }).pong).toBe(
      "number",
    )

    const postPing = await fetch(`${base}/api/ping`, {
      method: "POST",
      headers: {
        origin: "null",
        "content-type": "application/json",
        "x-open-bot-page-token": pageToken,
        "x-open-bot-owner-token": ownerToken,
      },
      body: "{}",
    })
    expect(postPing.status).toBe(405)
    expect(postPing.headers.get("access-control-allow-origin")).toBe("*")

    const missingPub = await fetch(`${base}/api/missing`, {
      headers: { origin: "null", "x-open-bot-page-token": pageToken },
    })
    expect(missingPub.status).toBe(403)
    expect(missingPub.headers.get("access-control-allow-origin")).toBe("*")

    const missing = await fetch(`${base}/api/missing`, {
      headers: {
        origin: "null",
        "x-open-bot-page-token": pageToken,
        "x-open-bot-owner-token": ownerToken,
      },
    })
    expect(missing.status).toBe(404)
    expect(missing.headers.get("access-control-allow-origin")).toBe("*")

    const rootDoc = await fetch(`${base}/`, { headers: { origin: "null" } })
    expect(rootDoc.status).toBe(200)
    expect(rootDoc.headers.get("access-control-allow-origin")).toBe("*")

    const rootHead = await fetch(`${base}/`, {
      method: "HEAD",
      headers: { origin: "null" },
    })
    expect(rootHead.status).toBe(200)
    expect(rootHead.headers.get("access-control-allow-origin")).toBe("*")

    const wsForbidden = await fetch(`${base}/api/ws`, {
      headers: { origin: "null", "x-open-bot-page-token": pageToken },
    })
    expect(wsForbidden.status).toBe(403)
    expect(wsForbidden.headers.get("access-control-allow-origin")).toBe("*")

    const hello = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
        headers: {
          "x-open-bot-page-token": pageToken,
          "x-open-bot-owner-token": ownerToken,
        },
      })
      const timer = setTimeout(() => {
        ws.close()
        reject(new Error("ws hello timed out"))
      }, 5000)
      ws.addEventListener("message", (event) => {
        clearTimeout(timer)
        ws.close()
        resolve(String(event.data))
      })
      ws.addEventListener("error", (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
    expect(JSON.parse(hello)).toMatchObject({ type: "hello" })

    proc.kill()
    await proc.exited
    proc = null

    // 2. Live HTMLBundle mode (OPEN_BOT_PAGE_UI unset)
    const live = await bootScaffold(dir, { OPEN_BOT_PAGE_UI: undefined })
    proc = live.proc
    const liveDoc = await fetch(`${live.base}/`)
    expect(liveDoc.status).toBe(200)
    expect(await liveDoc.text()).toContain("demo-page")
    const livePreflight = await fetch(`${live.base}/api/ping`, {
      method: "OPTIONS",
      headers: { origin: "null" },
    })
    expect(livePreflight.status).toBe(204)
    expect(livePreflight.headers.get("access-control-allow-origin")).toBe("*")
    const livePingPub = await fetch(`${live.base}/api/ping`, {
      headers: { origin: "null", "x-open-bot-page-token": pageToken },
    })
    expect(livePingPub.status).toBe(403)
    const livePing = await fetch(`${live.base}/api/ping`, {
      headers: {
        origin: "null",
        "x-open-bot-page-token": pageToken,
        "x-open-bot-owner-token": ownerToken,
      },
    })
    expect(livePing.status).toBe(200)
    expect(livePing.headers.get("access-control-allow-origin")).toBe("*")
  } finally {
    if (proc) {
      proc.kill()
      await proc.exited
    }
    rmSync(home, { recursive: true, force: true })
  }
}, 25_000)

test("ob-plugin new resolves author from marketplace account name, then gh login, then placeholder", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-author-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
case "$*" in
  */api/plugins/marketplace/author*)
    printf '%s\\n' "\${MARKET_AUTHOR_JSON:-{\\"author\\":null}}"
    ;;
  */api/projects*)
    while [ "$1" != -d ]; do shift; done
    printf '%s' "$2" | jq '{project: (. + {id:"p1"})}'
    ;;
  *)
    printf '%s\\n' '{}'
    ;;
esac
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  [ -n "$FAKE_GH_LOGIN" ] && exit 0 || exit 1
fi
if [ "$1" = "api" ] && [ "$2" = "user" ]; then
  printf '%s\\n' "$FAKE_GH_LOGIN"
  exit 0
fi
exit 1
`,
    )
    chmodSync(join(bin, "gh"), 0o755)

    // 1. Marketplace account name wins for author; gh login populates repo
    const r1 = await run(home, ["new", "first-app"], bin, {
      MARKET_AUTHOR_JSON: '{"author":"alice-market"}',
      FAKE_GH_LOGIN: "alice-gh",
    })
    expect(r1.code).toBe(0)
    expect(r1.stderr).toBe("")
    const m1 = JSON.parse(
      readFileSync(
        join(home, "plugins-create/first-app/open-bot.plugin.json"),
        "utf8",
      ),
    )
    expect(m1.author).toBe("alice-market")
    expect(m1.repo).toBe("alice-gh/first-app")

    // 2. When marketplace author is null, gh login fills both author and repo
    const r2 = await run(home, ["new", "second-app"], bin, {
      MARKET_AUTHOR_JSON: '{"author":null}',
      FAKE_GH_LOGIN: "bob-gh",
    })
    expect(r2.code).toBe(0)
    const m2 = JSON.parse(
      readFileSync(
        join(home, "plugins-create/second-app/open-bot.plugin.json"),
        "utf8",
      ),
    )
    expect(m2.author).toBe("bob-gh")
    expect(m2.repo).toBe("bob-gh/second-app")

    // 3. When neither is available, falls back to placeholder
    const r3 = await run(home, ["new", "third-app"], bin, {
      MARKET_AUTHOR_JSON: '{"author":null}',
      FAKE_GH_LOGIN: "",
    })
    expect(r3.code).toBe(0)
    const m3 = JSON.parse(
      readFileSync(
        join(home, "plugins-create/third-app/open-bot.plugin.json"),
        "utf8",
      ),
    )
    expect(m3.author).toBe("open-bot agent")
    expect(m3.repo).toBe("OWNER/third-app")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin doctor warns when manifest author is still 'open-bot agent'", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-doctor-author-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
case "$*" in
  */api/plugins/validate*) printf '%s\\n' '{"ok":true}' ;;
  *) exit 0 ;;
esac
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const dir = join(home, "plugins-create/author-check")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "open-bot.plugin.json"),
      JSON.stringify({
        id: "author-check",
        name: "Author Check",
        version: "1.0.0",
        description: "Check author warning.",
        author: "open-bot agent",
        repo: "octocat/author-check",
        category: "utilities",
        tags: [],
      }),
    )
    const warned = await run(home, ["doctor", dir], bin)
    expect(warned.stdout).toContain(
      'warning: manifest author is still the default "open-bot agent"',
    )

    writeFileSync(
      join(dir, "open-bot.plugin.json"),
      JSON.stringify({
        id: "author-check",
        name: "Author Check",
        version: "1.0.0",
        description: "Check author warning.",
        author: "octocat",
        repo: "octocat/author-check",
        category: "utilities",
        tags: [],
      }),
    )
    const clean = await run(home, ["doctor", dir], bin)
    expect(clean.stdout).not.toContain('still the default "open-bot agent"')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ob-plugin handles unreviewed plugins across search, info, review, install, and update", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-unrev-cli-"))
  try {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/api/plugins/market") {
          return Response.json({
            plugins: [
              {
                id: "video-studio",
                name: "Video Studio",
                version: "2.0.0",
                status: "approved",
                securityStatus: "unreviewed",
                description: "Large video editor",
                downloads: 42,
                trust: { trustworthy: 7, untrustworthy: 2 },
              },
            ],
          })
        }
        if (url.pathname === "/api/plugins/market/video-studio") {
          return Response.json({
            plugin: {
              id: "video-studio",
              name: "Video Studio",
              version: "2.0.0",
              status: "approved",
              description: "Large video editor",
              author: "alice",
              repo: "alice/video-studio",
              category: "media",
              tags: ["video"],
              downloads: 42,
              priceCents: null,
            },
            security: { status: "unreviewed" },
            trust: {
              version: "2.0.0",
              trustworthy: 7,
              untrustworthy: 2,
              totalTrustworthy: 7,
              totalUntrustworthy: 2,
            },
            versions: [
              { version: "2.0.0", securityStatus: "unreviewed" },
              { version: "1.0.0", securityStatus: null },
            ],
          })
        }
        if (url.pathname === "/api/plugins/installed/video-studio/inspect") {
          return Response.json({
            pluginId: "video-studio",
            name: "Video Studio",
            version: "2.0.0",
            source: "marketplace",
            enabled: true,
            marketplaceSecurityStatus: "unreviewed",
            files: [
              {
                name: "editor.ts",
                source: "src/editor.ts",
                exec: false,
                installedPath: "/usr/local/bin/ob-plugin-video-studio-editor.ts",
              },
            ],
            permissions: ["Runs a dashboard page"],
            setupCommands: [],
          })
        }
        if (url.pathname === "/api/plugins/trust-requests" && req.method === "POST") {
          const reqBody = (await req.json()) as Record<string, unknown>
          return Response.json(
            {
              request: {
                id: "tr-cli-1",
                pluginId: reqBody.pluginId,
                version: "2.0.0",
                recommendedVerdict: reqBody.recommendedVerdict,
                analysis: reqBody.analysis,
                status: "pending",
              },
            },
            { status: 201 },
          )
        }
        if (url.pathname === "/api/plugins/review") {
          return Response.json({
            pluginId: "video-studio",
            version: "2.0.0",
            status: "unreviewed",
            security: {
              status: "unreviewed",
              notes: [{ title: "Payload code not security reviewed (too large)" }],
            },
          })
        }
        if (url.pathname === "/api/plugins/install" && req.method === "POST") {
          const reqBody = (await req.json().catch(() => ({}))) as {
            operationId?: string
          }
          if (reqBody.operationId) {
            return Response.json(
              {
                operation: {
                  id: reqBody.operationId,
                  state: "running",
                  step: "reading_marketplace_manifest",
                },
              },
              { status: 202 },
            )
          }
          return Response.json(
            {
              error:
                "Unreviewed plugins cannot be installed by the desktop agent.",
              code: "human_only",
              securityStatus: "unreviewed",
            },
            { status: 403 },
          )
        }
        if (url.pathname.startsWith("/api/plugins/install-status/")) {
          const opId = url.pathname.slice("/api/plugins/install-status/".length)
          return Response.json({
            operation: {
              id: opId,
              state: "failed",
              step: "reading_marketplace_manifest",
              httpStatus: 403,
            },
            error:
              "Unreviewed plugins cannot be installed by the desktop agent.",
            code: "human_only",
            securityStatus: "unreviewed",
            trust: {
              version: "2.0.0",
              trustworthy: 7,
              untrustworthy: 2,
              recentReports: [
                {
                  version: "2.0.0",
                  author: "bob",
                  reason: "Unexpected network request on startup.",
                },
              ],
            },
            permissions: ["Runs a dashboard page"],
            setupCommands: [],
          })
        }
        return Response.json({ error: "not found" }, { status: 404 })
      },
    })
    const env = {
      CONTROL_URL: `http://127.0.0.1:${server.port}`,
      OPEN_BOT_CONTROL_URL: `http://127.0.0.1:${server.port}`,
      OPEN_BOT_TOKEN: "test-token",
    }
    try {
      // 1. search shows [approved, unreviewed] and [trust: +7/-2]
      const searchRes = await run(home, ["search", "video"], undefined, env)
      expect(searchRes.code).toBe(0)
      expect(searchRes.stdout).toContain("[approved, unreviewed]")
      expect(searchRes.stdout).toContain("[trust: +7/-2]")

      // 2. info surfaces trust and keeps null securityStatus as null (not "unreviewed")
      const infoRes = await run(home, ["info", "video-studio"], undefined, env)
      expect(infoRes.code).toBe(0)
      const infoJson = JSON.parse(infoRes.stdout)
      expect(infoJson.trust).toMatchObject({ trustworthy: 7, untrustworthy: 2 })
      expect(infoJson.review.latest).toBe("unreviewed")
      expect(infoJson.review.versions).toEqual([
        { version: "2.0.0", status: "unreviewed" },
        { version: "1.0.0", status: null },
      ])

      // 3. review exits 0 for unreviewed with clear stderr warning
      const reviewRes = await run(
        home,
        ["review", "video-studio", "--version", "2.0.0"],
        undefined,
        env,
      )
      expect(reviewRes.code).toBe(0)
      expect(reviewRes.stderr).toContain("unreviewed")
      expect(reviewRes.stderr).toContain("automated security review incomplete")

      // 4. install on unreviewed plugin handles 403 human_only with trust/warnings + Dashboard guidance (exit 2)
      const instRes = await run(
        home,
        ["install", "video-studio", "--yes"],
        undefined,
        env,
      )
      expect(instRes.code).toBe(2)
      expect(instRes.stdout).toContain("NOT been fully security reviewed")
      expect(instRes.stdout).toContain("7 trustworthy, 2 not trustworthy")
      expect(instRes.stdout).toContain("Unexpected network request on startup.")
      expect(instRes.stderr).toContain("Dashboard (Plugins → Marketplace)")

      // 5. --allow-unreviewed flag is refused with exit 2 directing to Dashboard
      const flagRes = await run(
        home,
        ["install", "video-studio", "--allow-unreviewed"],
        undefined,
        env,
      )
      expect(flagRes.code).toBe(2)
      expect(flagRes.stderr).toContain("Dashboard (Plugins → Marketplace)")

      // 6. update onto an unreviewed version hits the same human_only gate (exit 2)
      const updRes = await run(
        home,
        ["update", "video-studio", "2.0.0"],
        undefined,
        env,
      )
      expect(updRes.code).toBe(2)
      expect(updRes.stdout).toContain("NOT been fully security reviewed")
      expect(updRes.stderr).toContain("Dashboard (Plugins → Marketplace)")

      // 7. install-status on a failed human_only unreviewed receipt also surfaces the gate (exit 2)
      const statusRes = await run(
        home,
        ["install-status", "op-unreviewed-1234567890"],
        undefined,
        env,
      )
      expect(statusRes.code).toBe(2)
      expect(statusRes.stdout).toContain("NOT been fully security reviewed")
      expect(statusRes.stderr).toContain("Dashboard (Plugins → Marketplace)")

      // 8. inspect lists on-disk files & marketplaceSecurityStatus for agent auditing
      const inspectRes = await run(
        home,
        ["inspect", "video-studio"],
        undefined,
        env,
      )
      expect(inspectRes.code).toBe(0)
      expect(JSON.parse(inspectRes.stdout)).toMatchObject({
        pluginId: "video-studio",
        marketplaceSecurityStatus: "unreviewed",
        files: [
          {
            installedPath: "/usr/local/bin/ob-plugin-video-studio-editor.ts",
          },
        ],
      })

      // 9. ask-trust submits a pending human confirmation request to the dashboard
      const askTrustRes = await run(
        home,
        [
          "ask-trust",
          "video-studio",
          "--verdict",
          "trustworthy",
          "--analysis",
          "Inspected all installed files; no unexpected network calls.",
        ],
        undefined,
        env,
      )
      expect(askTrustRes.code).toBe(0)
      expect(JSON.parse(askTrustRes.stdout)).toMatchObject({
        request: {
          id: "tr-cli-1",
          pluginId: "video-studio",
          recommendedVerdict: "trustworthy",
          status: "pending",
        },
      })
      expect(askTrustRes.stderr).toContain("dashboard")
    } finally {
      server.stop(true)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("Worker publish stops before Git, release uploads or marketplace calls", async () => {
  const home = mkdtempSync(join(tmpdir(), "worker-publish-"))
  try {
    const bin = fakeCurl(home, '{"ok":true}')
    for (const cmd of ["git", "gh", "bun"]) {
      writeFileSync(join(bin, cmd), '#!/bin/sh\ntouch "$HOME/ran"\nexit 1\n', {
        mode: 0o755,
      })
    }
    writeFileSync(
      join(home, "open-bot.plugin.json"),
      JSON.stringify({
        id: "worker-test",
        version: "0.1.0",
        repo: "example/test",
        worker: {},
        dashboard: { pages: { ui: "index.html" } },
      }),
    )
    writeFileSync(join(home, "index.html"), "<html></html>")
    for (const flags of [[], ["--dev", "--yes"], ["--attach-asset"]]) {
      const result = await run(home, ["publish", home, ...flags], bin)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain("Worker publishing is disabled")
      expect(existsSync(join(home, "curl.args"))).toBe(false)
    }
    await run(home, ["validate", home], bin)
    expect(
      JSON.parse(readFileSync(join(home, "curl.body"), "utf8")).purpose,
    ).toBe("author")
    expect(existsSync(join(home, "ran"))).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("Worker doctor validates as an author and status discloses no credentials", async () => {
  const home = mkdtempSync(join(tmpdir(), "worker-doctor-"))
  try {
    const bin = fakeCurl(
      home,
      JSON.stringify({
        ok: true,
        permissions: ["Authenticated POST /orders → LEDGER.record"],
      }),
    )
    const dir = join(import.meta.dir, "../examples/workers/intake")
    const result = await run(home, ["doctor", dir], bin)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("Static Worker check only")
    expect(result.stdout).toContain("LEDGER.record")
    expect(
      JSON.parse(readFileSync(join(home, "curl.body"), "utf8")).purpose,
    ).toBe("author")
    fakeCurl(
      home,
      JSON.stringify({
        plugins: [
          {
            pluginId: "order-intake",
            version: "1",
            enabled: true,
            manifest: { worker: { entry: "worker.ts" } },
            workerStatus: {
              route: "POST /orders",
              permission: "LEDGER.record",
              granted: false,
            },
            secret: "PRIVATE",
            endpointDigest: "PRIVATE",
          },
          {
            pluginId: "occupancy",
            version: "1",
            enabled: true,
            manifest: {
              worker: {
                entry: "worker.ts",
                objects: [{ binding: "ROOMS", version: 2 }],
                socket: { path: "/rooms", protocol: "openbot.rooms.v2" },
              },
            },
            connections: [{ id: "PRIVATE" }],
          },
          {
            pluginId: "room-counter",
            version: "1",
            enabled: true,
            manifest: {
              worker: { entry: "worker.ts", objects: [{ binding: "ROOMS" }] },
            },
            alarm: { id: "PRIVATE" },
          },
          {
            pluginId: "live-room",
            version: "1",
            enabled: true,
            manifest: {
              worker: {
                entry: "worker.ts",
                objects: [{ binding: "ROOMS" }],
                socket: { path: "/rooms", protocol: "openbot.rooms.v1" },
              },
            },
            connections: [{ id: "PRIVATE" }],
          },
        ],
      }),
    )
    const status = await run(home, ["status", "order-intake"], bin)
    expect(status.code).toBe(0)
    expect(status.stdout).toContain(
      "POST /orders · LEDGER.record · owner grant required",
    )
    expect(status.stdout).toContain("Config → Workers")
    expect(status.stdout).not.toContain("PRIVATE")
    const rooms = await run(home, ["status", "room-counter"], bin)
    expect(rooms.code).toBe(0)
    expect(rooms.stdout).toContain(
      "rooms.v1 · requires room membership, increment and alarm grants",
    )
    expect(rooms.stdout).not.toContain("PRIVATE")
    expect(rooms.stdout).not.toContain("WebSocket")
    const occupancy = await run(home, ["status", "occupancy"], bin)
    expect(occupancy.code).toBe(0)
    expect(occupancy.stdout).toContain("optional decrement and reset alarm")
    expect(occupancy.stdout).toContain("openbot.rooms.v2")
    expect(occupancy.stdout).not.toContain("PRIVATE")
    const live = await run(home, ["status", "live-room"], bin)
    expect(live.code).toBe(0)
    expect(live.stdout).toContain("Owner-only WebSocket /rooms · openbot.rooms.v1")
    expect(live.stdout).not.toContain("PRIVATE")
    expect(readFileSync(join(home, "curl.args"), "utf8")).toContain(
      "/api/plugins/installed",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
