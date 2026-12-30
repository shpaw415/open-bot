import { expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProtectedVault, slots } from "../apps/control/src/protected-vault"
import {
  type PluginSecretsAdapter,
  SecretRequests,
} from "../apps/control/src/secret-requests"

const script = join(import.meta.dir, "ob-secret.sh")

// Capture each invocation and emulate the status suffix only for --write-out.
function fakeCurl(home: string, status = 201) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
 printf '%s\\n' "$@" > "$CURL_ARGS"
 echo call >> "$HOME/calls"
 prev=""
 for arg in "$@"; do
   if [ "$prev" = "--data" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
   prev="$arg"
 done
 case " $* " in
   *' --write-out '*)
     [ ${status} != 0 ] || exit 28
     if [ ${status} = 200 ]; then echo '{"status":200,"data":{"item":{"count":2}}}'
     else echo '{"error":"refused"}'; fi
     printf '%s' '${status}' ;;
   *) echo '{"id":"sr_x"}' ;;
 esac
 exit 0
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
      OPEN_BOT_CONTROL_URL: "http://control.test",
      PATH: `${join(home, "bin")}:${process.env.PATH ?? ""}`,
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
  return { code, stdout, stderr }
}

function body(home: string) {
  return JSON.parse(readFileSync(join(home, "curl.body"), "utf8")) as Record<
    string,
    unknown
  >
}

test("list aliases vault while list SESSION still lists requests", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  try {
    for (const args of [["list"], ["vault"], ["list", "ses_a"]]) {
      expect((await run(home, args)).code).toBe(0)
      const route = args.length === 1 ? "vault" : "requests?sessionId=ses_a"
      expect(readFileSync(join(home, "curl.args"), "utf8")).toContain(
        `http://control.test/api/secrets/${route}\n`,
      )
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("fetch posts public arguments without a session and returns the envelope", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home, 200)
  try {
    const source = "api/inventory/READ_KEY"
    const endpoint = "GET https://example.org/items"
    const query = ["sku=A B&=", "count=2"]
    const result = await run(home, [
      "fetch", source, "--endpoint", endpoint, ...query.flatMap(q => ["--query", q]),
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ status: 200, data: { item: { count: 2 } } })
    expect(body(home)).toEqual({ source, endpoint, query })
    const args = readFileSync(join(home, "curl.args"), "utf8").split("\n")
    expect(args).toContain("Authorization: Bearer test")
    expect(args).toContain("http://control.test/api/secrets/fetch")
    expect(Number(args[args.indexOf("--max-time") + 1])).toBeGreaterThan(17)
    expect(args).not.toContain("--retry")
    const alias = "quick-tool/inventory/READ_KEY"
    const json = '{"count":2, "active":false}'
    expect((await run(home, ["fetch", alias, "--json", json])).code).toBe(0)
    expect(body(home)).toEqual({ source: alias, json })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("fetch never replays a redirect, refusal, failure or timeout", async () => {
  for (const status of [307, 403, 503, 0]) {
    const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
    fakeCurl(home, status)
    try {
      const source = "api/inventory/READ_KEY"
      const result = await run(home, ["fetch", source])
      expect(result.code).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain(status ? `HTTP ${status}` : "do not replay")
      expect(body(home)).toEqual({ source })
      expect(readFileSync(join(home, "calls"), "utf8")).toBe("call\n")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test("fetch refuses ambiguous arguments before dispatch", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  try {
    const endpoint = "GET https://example.org/items"
    for (const flags of [
      ["--endpoint", endpoint, "--endpoint", endpoint],
      ["--json", "{}", "--query", "a=b"],
      ["--query", "a=b", "--json", "{}"],
      ["--json", "{}", "--json", "{}"],
      ["--query", "missing"],
      ["--session", "ses_a"],
    ]) {
      expect((await run(home, ["fetch", "api/inventory/READ_KEY", ...flags])).code).toBe(2)
    }
    expect(readdirSync(home)).not.toContain("calls")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

const REQUEST = [
  "request",
  "--session",
  "ses_a",
  "--operation",
  "plugin.store",
  "--target",
  "plugin/weather-pro",
]

test("hands-free plugin setup checks the card and saves via stdin without exposing the result", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-browser-"))
  const keySite = "https://console.weather.test"
  const key = "synthetic_browser_key"
  const bucket = new SecretRequests()
  const origin = "https://dashboard.test"
  const saved: string[] = []
  const context = {
    userId: "user",
    valid: async (id: string) => id === "ses_a",
    changed() {},
    wake() {},
    plugins: {
      target: () => ({
        pluginId: "weather-pro",
        pluginName: "Weather",
        kind: "vault" as const,
        key: "weather-key",
        installation: "revision",
        revision: "empty:0",
        browserEligible: true,
      }),
      apply: async (_user: string, _target: unknown, value: string) => {
        saved.push(value)
        return { result: "accepted" as const }
      },
    },
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      bucket.handle(req, new URL(req.url), {
        ...context,
        origin: req.headers.has("authorization") ? null : origin,
      }),
  })
  const cli = async (args: string[], input = "") => {
    const proc = Bun.spawn(["bash", script, ...args], {
      env: {
        ...process.env,
        HOME: home,
        OPEN_BOT_LLM_TOKEN: "test",
        OPEN_BOT_CONTROL_URL: server.url.origin,
      },
      stdin: Buffer.from(input),
      stdout: "pipe",
      stderr: "pipe",
    })
    const stdout = await new Response(proc.stdout).text()
    const stderr = await new Response(proc.stderr).text()
    expect(stdout + stderr).not.toContain(key)
    return { code: await proc.exited, stdout }
  }
  try {
    const args = [...REQUEST, "--source", "weather-key", "--key-site", keySite]
    expect((await cli([...args, "--account", "other"])).code).toBe(2)
    const create = await cli(args)
    expect(create.code).toBe(0)
    const { id } = JSON.parse(create.stdout)
    const save = ["plugin-save", "ses_a", id]
    const input = JSON.stringify({ origin: keySite, key })
    expect((await cli(save, input)).code).toBe(1)
    const approved = await fetch(
      new URL("/api/secrets/requests/" + id + "/browser", server.url),
      {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "ses_a", origin: keySite }),
      },
    )
    expect(approved.ok).toBe(true)
    expect(JSON.parse((await cli(["status", id])).stdout).status).toBe(
      "browser-approved",
    )
    expect((await cli(save, "invalid")).code).toBe(1)
    expect((await cli(save, input + " ".repeat(8200) + input)).code).toBe(1)
    expect(saved).toEqual([])
    expect((await cli(save, input)).code).toBe(0)
    expect((await cli(save, input)).code).toBe(1)
    expect(saved).toEqual([key])
  } finally {
    bucket.clear()
    server.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
})

test("plugin.store builds the vault-slug request with optional metadata", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  try {
    const result = await run(home, [...REQUEST, "--source", "weather-key"])
    expect(result.code).toBe(0)
    const sent = body(home)
    expect(sent).toMatchObject({
      sessionId: "ses_a",
      operation: "plugin.store",
      target: "plugin/weather-pro",
      source: "weather-key",
    })
    expect("account" in sent).toBe(false)
    expect("baseUrl" in sent).toBe(false)
    expect("destination" in sent).toBe(false)
    const withMeta = await run(home, [
      ...REQUEST,
      "--source",
      "weather-key",
      "--account",
      "acct_1",
      "--base-url",
      "https://weather.example.org",
    ])
    expect(withMeta.code).toBe(0)
    expect(body(home)).toMatchObject({
      account: "acct_1",
      baseUrl: "https://weather.example.org",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("plugin.store builds the config-key request without metadata flags", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  try {
    const result = await run(home, [...REQUEST, "--source", "config/apiKey"])
    expect(result.code).toBe(0)
    expect(body(home)).toMatchObject({
      source: "config/apiKey",
      target: "plugin/weather-pro",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("plugin.store usage errors never reach the control plane", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  const bad: string[][] = [
    [...REQUEST, "--source", ""],
    [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "plugin.store",
      "--target",
      "Weather_Pro",
      "--source",
      "k",
    ],
    [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "plugin.store",
      "--target",
      "weather-pro",
      "--source",
      "k",
    ],
    [...REQUEST, "--source", "config/apiKey", "--account", "acct_1"],
    [
      ...REQUEST,
      "--source",
      "config/apiKey",
      "--base-url",
      "https://x.example.org",
    ],
    [...REQUEST, "--source", "k", "--json", "{}"],
    [...REQUEST, "--source", "k", "--destination", "https://api.example.org/x"],
    [...REQUEST, "--source", "k", "--query", "a=b"],
    [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "plugin.store",
      "--target",
      "plugin/weather-pro",
      "--account",
      "",
    ],
  ]
  try {
    for (const args of bad) {
      const result = await run(home, args)
      expect(result.code).toBe(2)
    }
    // No fake-curl invocation across every usage refusal.
    expect(readdirSync(join(home)).includes("curl.args")).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the protected-vault request body is unchanged", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  try {
    const result = await run(home, [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "vault.store",
      "--target",
      "protected/github",
      "--destination",
      "https://api.example.org/items",
      "--method",
      "GET",
      "--expires-in",
      "3600",
    ])
    expect(result.code).toBe(0)
    const sent = body(home)
    expect(sent).toMatchObject({
      operation: "vault.store",
      target: "protected/github",
      destination: "https://api.example.org/items",
      method: "GET",
      expiresIn: 3600,
    })
    expect("account" in sent).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("#380 capabilities prints supported flags and unknown flags surface refresh guidance", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-caps-"))
  fakeCurl(home)
  try {
    const caps = await run(home, ["capabilities"])
    expect(caps.code, caps.stderr).toBe(0)
    const parsed = JSON.parse(caps.stdout) as {
      cli: string
      capabilities: string[]
      requestFlags: string[]
      commands: string[]
    }
    expect(parsed.cli).toBe("ob-secret")
    expect(parsed.capabilities).toContain("custom-slots")
    expect(parsed.capabilities).toContain("github-git")
    expect(parsed.requestFlags).toEqual(
      expect.arrayContaining(["--destination", "--method", "--expires-in"]),
    )
    expect(parsed.commands).toEqual(
      expect.arrayContaining(["capabilities", "git"]),
    )

    const badFlag = await run(home, [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "vault.store",
      "--future-flag",
      "val",
    ])
    expect(badFlag.code).toBe(2)
    expect(badFlag.stderr).toContain("unknown flag")
    expect(badFlag.stderr).toContain("--destination")
    expect(badFlag.stderr).toContain("bun run images && bun run update")

    const badCmd = await run(home, ["unknown-subcmd"])
    expect(badCmd.code).toBe(2)
    expect(badCmd.stderr).toContain("unknown command")
    expect(badCmd.stderr).toContain("bun run images && bun run update")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function pktLine(text: string) {
  return `${(text.length + 4).toString(16).padStart(4, "0")}${text}`
}

async function execGit(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`)
  return stdout
}

test("#396 ob-secret git clone, pull, push and ls-remote work end-to-end through the vault proxy without leaking credentials", async () => {
  const root = mkdtempSync(join(tmpdir(), "ob-secret-git-e2e-"))
  const bare = join(root, "bare.git")
  const seed = join(root, "seed")
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })

  const pat = "ghp_e2e_vault_token_secret_42"
  const llmToken = "llm_e2e_bearer_token"
  const repo = "M2Tech-Solutions/maza-bar-a-pates"

  // Create a real bare repository with one initial commit.
  await execGit(root, ["init", "--bare", bare])
  await execGit(root, ["init", "-b", "main", seed])
  writeFileSync(join(seed, "README.md"), "initial\n")
  await execGit(seed, ["add", "README.md"])
  await execGit(seed, ["commit", "-m", "init"])
  await execGit(seed, ["remote", "add", "origin", bare])
  await execGit(seed, ["push", "-u", "origin", "main"])
  await execGit(bare, ["symbolic-ref", "HEAD", "refs/heads/main"])

  const expectedAuth = `Basic ${Buffer.from(`x-access-token:${pat}`).toString("base64")}`

  // Mock GitHub Smart-HTTP server backed by real git upload-pack / receive-pack.
  const githubServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== expectedAuth) {
        return new Response("unauthorized", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="GitHub"' },
        })
      }
      const url = new URL(req.url)
      const gitProto = req.headers.get("git-protocol")
      const env = {
        ...process.env,
        ...(gitProto ? { GIT_PROTOCOL: gitProto } : {}),
      }
      if (url.pathname === `/${repo}.git/info/refs`) {
        const service = url.searchParams.get("service")
        if (service !== "git-upload-pack" && service !== "git-receive-pack") {
          return new Response("forbidden", { status: 403 })
        }
        const sub = service === "git-upload-pack" ? "upload-pack" : "receive-pack"
        const proc = Bun.spawn(
          ["git", sub, "--stateless-rpc", "--advertise-refs", bare],
          { env, stdout: "pipe", stderr: "pipe" },
        )
        const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
        await proc.exited
        const header = Buffer.from(`${pktLine(`# service=${service}\n`)}0000`)
        return new Response(Buffer.concat([header, out]), {
          status: 200,
          headers: {
            "content-type": `application/x-${service}-advertisement`,
            "set-cookie": "gh_should_strip=1",
          },
        })
      }
      if (
        url.pathname === `/${repo}.git/git-upload-pack` ||
        url.pathname === `/${repo}.git/git-receive-pack`
      ) {
        const sub = url.pathname.endsWith("git-upload-pack")
          ? "upload-pack"
          : "receive-pack"
        let bodyBytes = new Uint8Array(await req.arrayBuffer())
        if (req.headers.get("content-encoding") === "gzip") {
          bodyBytes = Bun.gunzipSync(bodyBytes)
        }
        const proc = Bun.spawn(["git", sub, "--stateless-rpc", bare], {
          env,
          stdin: bodyBytes,
          stdout: "pipe",
          stderr: "pipe",
        })
        const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
        await proc.exited
        return new Response(out, {
          status: 200,
          headers: {
            "content-type": `application/x-git-${sub}-result`,
          },
        })
      }
      return new Response("not found", { status: 404 })
    },
  })

  const vault = new ProtectedVault(join(root, "vault"), join(root, "keys"))
  vault.apply("u1", slots[0], null, "store", pat, true)
  const noPlugins: PluginSecretsAdapter = {
    target: () => null,
    apply: async () => ({ result: "refused" }),
  }
  const bucket = new SecretRequests(
    async () => "accepted",
    600000,
    vault,
    async () => ["1.1.1.1"],
    undefined,
    { upstreamOrigin: `http://127.0.0.1:${githubServer.port}` },
  )
  const agentCtx = {
    userId: "u1",
    origin: null as string | null,
    valid: async (id: string) => id === "ses_1",
    changed: () => {},
    wake: () => {},
    plugins: noPlugins,
  }
  const dashCtx = { ...agentCtx, origin: "https://bot.example" }

  const controlServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${llmToken}`) {
        return Response.json({ error: "unauthorized" }, { status: 401 })
      }
      const url = new URL(req.url)
      return bucket.handle(req, url, agentCtx)
    },
  })

  const runReal = async (args: string[], cwd = work) => {
    const proc = Bun.spawn(["bash", script, ...args], {
      cwd,
      env: {
        ...process.env,
        HOME: work,
        OPEN_BOT_LLM_TOKEN: llmToken,
        OPEN_BOT_CONTROL_URL: `http://127.0.0.1:${controlServer.port}`,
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

  const approveGit = async (
    operation: "github.git.read" | "github.git.push",
    gitLease?: { durationSeconds: number },
  ) => {
    const reqUrl = new URL("http://control/api/secrets/requests")
    const createBody = JSON.stringify({
      sessionId: "ses_1",
      operation,
      source: "api/github/GITHUB_TOKEN",
      target: repo,
    })
    const createRes = await bucket.handle(
      new Request(reqUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(createBody)),
        },
        body: createBody,
      }),
      reqUrl,
      agentCtx,
    )
    const card = (await createRes.json()) as { id: string }
    const subUrl = new URL(`http://control/api/secrets/requests/${card.id}/submit`)
    const subBody = JSON.stringify({
      sessionId: "ses_1",
      ...(gitLease ? { gitLease } : {}),
    })
    const subRes = await bucket.handle(
      new Request(subUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(subBody)),
          origin: "https://bot.example",
        },
        body: subBody,
      }),
      subUrl,
      dashCtx,
    )
    const done = (await subRes.json()) as { gitGrant: { id: string } }
    return done.gitGrant.id
  }

  try {
    // 1. Without a grant, ob-secret git clone fails with actionable request command.
    const noGrant = await runReal(["git", "clone", repo, "no-grant"])
    expect(noGrant.code).toBe(1)
    expect(noGrant.stderr).toContain("github.git.read")
    expect(noGrant.stderr).toContain(repo)

    // 2. Forbidden git flags (incl. attached -c*, clone -u, --recurse-submodules) and non-GitHub remotes are refused.
    for (const badArgs of [
      ["git", "clone", "-c", "http.extraHeader=x", repo],
      ["git", "clone", "-chttp.proxy=http://evil", repo],
      ["git", "clone", "-u", "evil-upload-pack", repo],
      ["git", "clone", "--recurse-submodules", repo],
    ]) {
      const badFlag = await runReal(badArgs)
      expect(badFlag.code).toBe(2)
      expect(badFlag.stderr).toContain("not permitted")
    }
    const badHost = await runReal(["git", "clone", "https://evil.example/a/b.git"])
    expect(badHost.code).toBe(2)
    expect(badHost.stderr).toContain("not a valid GitHub repository")

    // 3. One-shot read grant: clone succeeds, .git/config is clean, and grant burns on exit.
    const oneshotId = await approveGit("github.git.read")
    const cloneRes = await runReal([
      "git",
      "clone",
      "--grant",
      oneshotId,
      repo,
      "cloned",
    ])
    expect(cloneRes.code, cloneRes.stderr).toBe(0)
    const clonedDir = join(work, "cloned")
    expect(readFileSync(join(clonedDir, "README.md"), "utf8")).toBe("initial\n")

    const gitConfig = readFileSync(join(clonedDir, ".git/config"), "utf8")
    expect(gitConfig).toContain(`url = https://github.com/${repo}.git`)
    expect(gitConfig).not.toContain(oneshotId)
    expect(gitConfig).not.toContain(llmToken)
    expect(gitConfig).not.toContain(pat)
    expect(gitConfig).not.toContain(`127.0.0.1:${controlServer.port}`)

    // One-shot grant was burned on exit -> reusing it fails.
    const reuseRes = await runReal(["git", "ls-remote", "--grant", oneshotId, repo])
    expect(reuseRes.code).toBe(1)
    expect(reuseRes.stderr).toContain("is not active")

    // 4. Owner opt-in read lease: auto-resolved without --grant and reusable across ls-remote (.git/ + trace env scrubbed) + pull.
    await approveGit("github.git.read", { durationSeconds: 3600 })
    const lsProc = Bun.spawn(
      ["bash", script, "git", "ls-remote", `https://github.com/${repo}.GIT/`],
      {
        cwd: work,
        env: {
          ...process.env,
          HOME: work,
          OPEN_BOT_LLM_TOKEN: llmToken,
          OPEN_BOT_CONTROL_URL: `http://127.0.0.1:${controlServer.port}`,
          GIT_TRACE_CURL: "1",
          GIT_CURL_VERBOSE: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [lsOut, lsErr, lsCode] = await Promise.all([
      new Response(lsProc.stdout).text(),
      new Response(lsProc.stderr).text(),
      lsProc.exited,
    ])
    expect(lsCode, lsErr).toBe(0)
    expect(lsOut).toContain("refs/heads/main")
    expect(lsErr).not.toContain(llmToken)
    expect(lsErr).not.toContain(pat)

    // Push a second commit to bare from seed, then pull via lease without --grant.
    writeFileSync(join(seed, "README.md"), "updated\n")
    await execGit(seed, ["commit", "-am", "second"])
    await execGit(seed, ["push", "origin", "main"])

    const pullRes = await runReal(["git", "pull", "-C", clonedDir])
    expect(pullRes.code, pullRes.stderr).toBe(0)
    expect(readFileSync(join(clonedDir, "README.md"), "utf8")).toBe("updated\n")

    // 5. Push grant works even when local remote uses SSH syntax (git@github.com:OWNER/REPO.git).
    await execGit(clonedDir, [
      "remote",
      "set-url",
      "origin",
      `git@github.com:${repo}.git`,
    ])
    writeFileSync(join(clonedDir, "README.md"), "pushed-via-proxy\n")
    await execGit(clonedDir, ["commit", "-am", "push test"])

    const pushGrantId = await approveGit("github.git.push")
    const pushRes = await runReal([
      "git",
      "push",
      "--grant",
      pushGrantId,
      "-C",
      clonedDir,
      "origin",
      "main",
    ])
    expect(pushRes.code, pushRes.stderr).toBe(0)

    // Verify bare repo received the commit.
    await execGit(seed, ["pull", "origin", "main"])
    expect(readFileSync(join(seed, "README.md"), "utf8")).toBe(
      "pushed-via-proxy\n",
    )
  } finally {
    bucket.clear()
    controlServer.stop(true)
    githubServer.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
})

test("provider requests carry just a public target and reject routing or credential options", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-provider-secret-"))
  fakeCurl(home)
  try {
    expect((await run(home, ["providers"])).code).toBe(0)
    expect(readFileSync(join(home, "curl.args"), "utf8")).toContain(
      "http://control.test/api/secrets/providers",
    )
    const args = [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "provider.store",
      "--target",
    ]
    for (const target of [
      "keys/openai",
      "voice/groq-stt",
      "voice/xai-tts",
      "keys/cloudflare/gatewayToken",
    ]) {
      expect((await run(home, [...args, target])).code).toBe(0)
      expect(body(home)).toEqual({
        sessionId: "ses_a",
        operation: "provider.store",
        target,
        source: "",
      })
    }
    for (const flag of [
      "--account",
      "--source",
      "--base-url",
      "--json",
      "--query",
      "--endpoint",
    ]) {
      expect(
        (await run(home, [...args, "keys/openai", flag, "invalid"])).code,
      ).toBe(2)
    }
    expect(
      readFileSync(join(home, "calls"), "utf8").trim().split("\n"),
    ).toHaveLength(5)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
