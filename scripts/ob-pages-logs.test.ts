import { describe, expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scanExchange } from "../apps/control/src/watchdog-rules"
import {
  BUILD_LOG_LABEL,
  type Deps,
  FUNCTIONS_LOG_LABEL,
  main,
  maskSecrets,
  normalizeWranglerDeployments,
  parseArgs,
  parseWranglerAuthToml,
  type RunResult,
  readWranglerStore,
  USAGE,
  wranglerConfigDir,
} from "./ob-pages-logs"

// Built at run time so no credential-shaped literal ever lands in the repo.
const wranglerToken = (body: string) => `cfoat_${body}`
const TOKEN = wranglerToken("FAKEoauthaccesstoken0123456789abcdef")
const REFRESH = "FAKE_refresh_token_value_0123456789abcdef"
const FRESH_TOKEN = wranglerToken("FAKrenewedaccesstoken0123456789abcd")
const ACCOUNT = "0123456789abcdef0123456789abcdef"
const OTHER_ACCOUNT = "fedcba9876543210fedcba9876543210"
const DEPLOYMENT = "550e8400-e29b-41d4-a716-446655440000"
const OTHER_DEPLOYMENT = "666e8400-e29b-41d4-a716-446655440000"
const NOW = new Date("2026-12-08T11:00:00Z")
const LATER = "2026-12-08T12:00:00.123Z"
const EARLIER = "2026-12-08T10:00:00.123Z"

const ROOT = join(import.meta.dir, "..")
const script = join(import.meta.dir, "ob-pages-logs.ts")

type Call = {
  url: string
  method?: string
  authorization: string | null
}

type Route = { match: RegExp; body?: unknown; status?: number }

const deploymentsPath = (account: string, project = "my-site") =>
  `/client/v4/accounts/${account}/pages/projects/${project}/deployments`
const deploymentPath = (id = DEPLOYMENT) => `${deploymentsPath(ACCOUNT)}/${id}`
const logsPath = (id = DEPLOYMENT) => `${deploymentPath(id)}/history/logs`

function oAuthFile(token = TOKEN, expires = LATER) {
  return `# Wrangler OAuth config — never print this file
oauth_token = "${token}"
expiration_time = "${expires}"
refresh_token = "${REFRESH}"
scopes = ["account:read", "user:read", "pages:write", "offline_access"]
`
}

function deployment(id: string, over: Record<string, unknown> = {}) {
  const short = id.slice(0, 8)
  return {
    id,
    aliases: [`https://${short}.my-site.pages.dev`],
    build_config: {
      web_analytics_tag: "cee1c73f6e4743d0b5e6bb1a0bcaabcc",
      web_analytics_token: "021e1057c18547eca7b79f2516f06o7x",
      build_caching: true,
      build_command: "npm run build",
      destination_dir: "build",
      root_dir: "/",
    },
    created_on: "2026-12-07T10:00:00.000Z",
    modified_on: "2026-12-07T10:02:11.000Z",
    deployment_trigger: {
      metadata: {
        branch: "main",
        commit_dirty: false,
        commit_hash: "ad9ccd918a81025731e10e40267e11273a263421",
        commit_message: "Update index.html",
      },
      type: "github:push",
    },
    env_vars: {
      NODE_VERSION: { type: "plain_text", value: "20" },
      API_TOKEN: {
        type: "secret_text",
        value: "PLAIN_SECRET_VALUE_0123456789",
      },
    },
    environment: "production",
    is_skipped: false,
    latest_stage: {
      ended_on: "2026-12-07T10:02:11.000Z",
      name: "build",
      started_on: "2026-12-07T10:00:05.000Z",
      status: "failure",
    },
    project_id: "7b162ea7-7367-4d67-bcde-1160995d5",
    project_name: "my-site",
    short_id: short,
    source: {
      config: {
        owner: "my-org",
        production_branch: "main",
        repo_name: "my-repo",
      },
      type: "github",
    },
    stages: [
      {
        ended_on: "2026-12-07T10:00:01.000Z",
        name: "queued",
        started_on: "2026-12-07T10:00:00.000Z",
        status: "success",
      },
      {
        ended_on: "2026-12-07T10:00:04.000Z",
        name: "clone_repo",
        started_on: "2026-12-07T10:00:01.000Z",
        status: "success",
      },
      {
        ended_on: "2026-12-07T10:02:11.000Z",
        name: "build",
        started_on: "2026-12-07T10:00:05.000Z",
        status: "failure",
      },
      { ended_on: null, name: "deploy", started_on: null, status: "idle" },
    ],
    url: `https://${short}.my-site.pages.dev`,
    uses_functions: true,
    ...over,
  }
}

const TWO_DEPLOYMENTS = {
  success: true,
  result: [deployment(DEPLOYMENT), deployment(OTHER_DEPLOYMENT)],
}

const GITHUB_TOKEN_LINE = `GITHUB_TOKEN=ghp_${"a".repeat(36)}`
// A 40-character base62 run: the exact shape of a Cloudflare API token.
const TOKEN_SHAPED_40 = [
  "AbCdEfGhIj",
  "KlMnOpQrSt",
  "UvWxYz0123",
  "456789AbCd",
].join("")
const LOG_LINES = [
  ...Array.from({ length: 294 }, (_, index) => ({
    line: `build step ${index + 1}`,
    ts: "2021-04-20T19:35:29.0749819Z",
  })),
  {
    line: "API_TOKEN=supersecretvalue123456",
    ts: "2021-04-20T19:35:29.0749819Z",
  },
  {
    line: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789",
    ts: "2021-04-20T19:35:30.0749819Z",
  },
  {
    line: "HEAD is now at ad9ccd918a81025731e10e40267e11273a263421",
    ts: "2021-04-20T19:35:30.0749819Z",
  },
  { line: `using credential ${TOKEN}`, ts: "2021-04-20T19:35:31.0749819Z" },
  { line: `cf token ${TOKEN_SHAPED_40}`, ts: "2021-04-20T19:35:31.0749819Z" },
  { line: GITHUB_TOKEN_LINE, ts: "2021-04-20T19:35:32.0749819Z" },
]
const BUILD_LOG = {
  success: true,
  result: {
    data: LOG_LINES,
    includes_container_logs: true,
    total: LOG_LINES.length,
  },
}

let nonGetRequests = 0

function fakeFetch(routes: Route[], calls: Call[]): Deps["fetch"] {
  return async (input, init) => {
    const url = new URL(input)
    const method = init?.method ?? "(none)"
    if (method !== "GET") nonGetRequests += 1
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({
      url: input,
      method,
      authorization: headers.Authorization ?? null,
    })
    const route = routes.find((entry) =>
      entry.match.test(url.pathname + url.search),
    )
    if (!route)
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 7000, message: "No route for that URI" }],
        }),
        { status: 404, headers: { "content-type": "application/json" } },
      )
    if (route.body instanceof Error) throw route.body
    return new Response(
      JSON.stringify(route.body ?? { success: true, result: [] }),
      {
        status: route.status ?? 200,
        headers: { "content-type": "application/json" },
      },
    )
  }
}

function withHome() {
  const home = mkdtempSync(join(tmpdir(), "ob-pages-logs-"))
  const writeOAuth = (token = TOKEN, expires = LATER, legacy = false) => {
    const dir = legacy
      ? join(home, ".wrangler", "config")
      : join(home, ".config", ".wrangler", "config")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "default.toml"), oAuthFile(token, expires))
    return join(dir, "default.toml")
  }
  const cleanup = () => rmSync(home, { recursive: true, force: true })
  return { home, writeOAuth, cleanup }
}

type RunOptions = {
  home: string
  env?: Record<string, string | undefined>
  routes?: Route[]
  wrangler?: string | null
  onWrangler?: (
    argv: string[],
    env: Record<string, string>,
  ) => RunResult | Promise<RunResult>
  now?: () => Date
}

async function run(args: string[], options: RunOptions) {
  const out: string[] = []
  const err: string[] = []
  const calls: Call[] = []
  const wranglerCalls: { argv: string[]; env: Record<string, string> }[] = []
  const code = await main(args, {
    env: { HOME: options.home, PATH: "/usr/bin:/bin", ...options.env },
    now: options.now ?? (() => NOW),
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    fetch: fakeFetch(options.routes ?? [], calls),
    which: () => options.wrangler ?? null,
    run: async (argv, _timeout, env) => {
      wranglerCalls.push({ argv, env })
      const onWrangler = options.onWrangler
      if (!onWrangler) throw new Error("wrangler must not run in this test")
      return onWrangler(argv, env)
    },
  })
  const stdout = out.join("")
  const stderr = err.join("")
  return {
    code,
    stdout,
    stderr,
    calls,
    wranglerCalls,
    json: parseJson(stdout),
    error: parseJson(stderr.trim().split("\n").at(-1) ?? "")?.error,
  }
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const okRoutes = (account = ACCOUNT): Route[] => [
  {
    match: new RegExp(`${deploymentsPath(account)}(\\?|$)`),
    body: TWO_DEPLOYMENTS,
  },
  {
    match: new RegExp(`${deploymentPath()}(\\?|$)`),
    body: { success: true, result: deployment(DEPLOYMENT) },
  },
  { match: new RegExp(`${logsPath()}$`), body: BUILD_LOG },
]

function expectNoSecrets(output: string) {
  for (const secret of [
    TOKEN,
    FRESH_TOKEN,
    REFRESH,
    "PLAIN_SECRET_VALUE_0123456789",
    "021e1057c18547eca7b79f2516f06o7x",
  ])
    expect(output).not.toContain(secret)
}

describe("ob-pages-logs deployments", () => {
  test("lists deployments through the documented REST endpoint with the Wrangler session, never printing it", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const result = await run(["deployments", "my-site", "--json"], {
        home,
        env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
        routes: okRoutes(),
      })
      expect(result.code).toBe(0)
      expect(result.json).toMatchObject({
        ok: true,
        verb: "deployments",
        project: "my-site",
        env: null,
        via: "rest",
        readOnly: true,
        account: ACCOUNT,
        count: 2,
        auth: { source: "wrangler_oauth", renewed: false },
      })
      expect(result.json.deployments[0]).toMatchObject({
        id: DEPLOYMENT,
        created: "2026-12-07T10:00:00.000Z",
        environment: "production",
        url: `https://${DEPLOYMENT.slice(0, 8)}.my-site.pages.dev`,
        status: "failure",
        stage: "build",
        buildCommand: "npm run build",
        isSkipped: false,
        trigger: {
          type: "github:push",
          branch: "main",
          commit: "ad9ccd9",
          commitDirty: false,
        },
      })
      expect(result.json.deployments[1].id).toBe(OTHER_DEPLOYMENT)
      expect(result.json).toHaveProperty("documentation")
      // One GET, carrying the session only in the Authorization header.
      expect(result.calls).toHaveLength(1)
      expect(result.calls[0]).toMatchObject({
        method: "GET",
        authorization: `Bearer ${TOKEN}`,
      })
      const url = new URL(result.calls[0]?.url ?? "")
      expect(url.pathname + url.search).toBe(
        `${deploymentsPath(ACCOUNT)}?page=1&per_page=10`,
      )
      expectNoSecrets(result.stdout + result.stderr)
      expect(result.wranglerCalls).toHaveLength(0)
    } finally {
      cleanup()
    }
  })

  test("text mode prints one line per deployment and the next step", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const result = await run(
        ["deployments", "my-site", "--limit", "1", "--env", "preview"],
        {
          home,
          env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
          routes: okRoutes(),
        },
      )
      expect(result.code).toBe(0)
      expect(result.stdout).toContain(
        "deployments for my-site (env: preview) — 1 shown, newest first, via Cloudflare API",
      )
      expect(result.stdout).toContain(
        "failure/build  production  github:push  main@ad9ccd9",
      )
      expect(result.stdout).toContain(`id ${DEPLOYMENT}  build: npm run build`)
      expect(result.stdout).not.toContain(OTHER_DEPLOYMENT)
      expect(result.stdout).toContain(
        "next: ob-pages-logs build my-site DEPLOYMENT_ID",
      )
      expect(
        Object.fromEntries(new URL(result.calls[0]?.url ?? "").searchParams),
      ).toEqual({ page: "1", env: "preview", per_page: "1" })
      expectNoSecrets(result.stdout + result.stderr)
    } finally {
      cleanup()
    }
  })

  test("falls back to the server page size when the API refuses per_page", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const routes: Route[] = [
        {
          match: /per_page=3/,
          status: 400,
          body: {
            success: false,
            errors: [
              { code: 8000024, message: "per_page must be between 1 and 10" },
            ],
          },
        },
        ...okRoutes(),
      ]
      const result = await run(
        ["deployments", "my-site", "--limit", "3", "--json"],
        {
          home,
          env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
          routes,
        },
      )
      expect(result.code).toBe(0)
      expect(result.json.count).toBe(2)
      expect(result.json.note).toContain("per_page")
      expect(result.calls).toHaveLength(2)
      expect(new URL(result.calls[1]?.url ?? "").search).toBe("?page=1")
    } finally {
      cleanup()
    }
  })

  test("resolves a single account through GET /accounts and refuses to guess between several", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const routes = (accounts: unknown[]): Route[] => [
        {
          match: /\/client\/v4\/accounts\?/,
          body: { success: true, result: accounts },
        },
        ...okRoutes(),
      ]
      const single = await run(["deployments", "my-site", "--json"], {
        home,
        routes: routes([{ id: ACCOUNT, name: "Demo Account" }]),
      })
      expect(single.code).toBe(0)
      expect(single.json.account).toBe(ACCOUNT)
      expect(single.calls[0]).toMatchObject({
        method: "GET",
        authorization: `Bearer ${TOKEN}`,
      })
      expect(single.calls[1]?.url).toContain(deploymentsPath(ACCOUNT))

      const several = await run(["deployments", "my-site", "--json"], {
        home,
        routes: routes([
          { id: ACCOUNT, name: "Demo Account" },
          { id: OTHER_ACCOUNT, name: "Other Account" },
        ]),
      })
      expect(several.code).toBe(1)
      expect(several.error).toMatchObject({
        code: "account_unresolved",
        reason: "ambiguous",
        accounts: [
          { id: ACCOUNT, name: "Demo Account" },
          { id: OTHER_ACCOUNT, name: "Other Account" },
        ],
      })
      expect(several.stdout).toBe("")
      expectNoSecrets(single.stdout + single.stderr + several.stderr)

      const picked = await run(
        ["deployments", "my-site", "--json", "--account", OTHER_ACCOUNT],
        {
          home,
          routes: [
            {
              match: new RegExp(`${deploymentsPath(OTHER_ACCOUNT)}(\\?|$)`),
              body: TWO_DEPLOYMENTS,
            },
          ],
        },
      )
      expect(picked.code).toBe(0)
      expect(picked.json.account).toBe(OTHER_ACCOUNT)
      expect(picked.calls).toHaveLength(1)
    } finally {
      cleanup()
    }
  })

  test("prefers CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID from the environment", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const result = await run(["deployments", "my-site", "--json"], {
        home,
        env: {
          CLOUDFLARE_API_TOKEN: "  env-token-0123456789abcdefghijklmnop  ",
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
        },
        routes: okRoutes(),
      })
      expect(result.code).toBe(0)
      expect(result.calls[0]?.authorization).toBe(
        "Bearer env-token-0123456789abcdefghijklmnop",
      )
      expect(result.json.auth).toEqual({
        source: "env_token",
        renewed: false,
        expiresAt: null,
      })
      expectNoSecrets(result.stdout)
      expect(result.stdout).not.toContain(
        "env-token-0123456789abcdefghijklmnop",
      )
    } finally {
      cleanup()
    }
  })

  test("reads the legacy ~/.wrangler directory before the XDG one, like Wrangler", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth(wranglerToken("FAKEstalexdgtoken0000000000000000"), EARLIER)
      writeOAuth(TOKEN, LATER, true)
      const result = await run(["deployments", "my-site", "--json"], {
        home,
        env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
        routes: okRoutes(),
      })
      expect(result.code).toBe(0)
      expect(result.calls[0]?.authorization).toBe(`Bearer ${TOKEN}`)
      const store = await readWranglerStore({
        env: { HOME: home },
        now: () => NOW,
      })
      expect(store).toMatchObject({
        status: "ok",
        token: TOKEN,
        scopes: ["account:read", "user:read", "pages:write", "offline_access"],
      })
    } finally {
      cleanup()
    }
  })
})

describe("ob-pages-logs build", () => {
  test("returns build metadata and the bounded, labelled BUILD LOG", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const result = await run(["build", "my-site", DEPLOYMENT, "--json"], {
        home,
        env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
        routes: okRoutes(),
      })
      expect(result.code).toBe(0)
      const build = result.json.build
      expect(result.json).toMatchObject({
        ok: true,
        verb: "build",
        via: "rest",
        readOnly: true,
        account: ACCOUNT,
      })
      expect(build).toMatchObject({
        kind: "build_log",
        id: DEPLOYMENT,
        environment: "production",
        status: "failure",
        stage: "build",
        buildConfig: {
          buildCommand: "npm run build",
          rootDir: "/",
          outputDir: "build",
          buildCaching: true,
        },
        source: {
          type: "github",
          repo: "my-org/my-repo",
          productionBranch: "main",
        },
        trigger: {
          type: "github:push",
          branch: "main",
          commit: "ad9ccd9",
          commitMessage: "Update index.html",
        },
        envVars: [
          { name: "API_TOKEN", type: "secret_text" },
          { name: "NODE_VERSION", type: "plain_text" },
        ],
      })
      expect(build.stages).toEqual([
        {
          name: "queued",
          status: "success",
          started: "2026-12-07T10:00:00.000Z",
          ended: "2026-12-07T10:00:01.000Z",
          durationMs: 1000,
        },
        {
          name: "clone_repo",
          status: "success",
          started: "2026-12-07T10:00:01.000Z",
          ended: "2026-12-07T10:00:04.000Z",
          durationMs: 3000,
        },
        {
          name: "build",
          status: "failure",
          started: "2026-12-07T10:00:05.000Z",
          ended: "2026-12-07T10:02:11.000Z",
          durationMs: 126_000,
        },
        {
          name: "deploy",
          status: "idle",
          started: null,
          ended: null,
          durationMs: null,
        },
      ])
      expect(build.log).toMatchObject({
        label: BUILD_LOG_LABEL,
        source: expect.stringContaining(
          "Get Pages deployment logs (documented endpoint)",
        ),
        undocumentedEndpoint: false,
        includesContainerLogs: true,
        totalLines: 300,
        shownLines: 200,
        truncated: true,
      })
      expect(build.log.lines).toHaveLength(200)
      expect(build.log.lines[0].line).toBe("build step 101")
      // Two GETs: the deployment, then its build log — both carrying the session.
      expect(result.calls.map((call) => new URL(call.url).pathname)).toEqual([
        deploymentPath(),
        logsPath(),
      ])
      expect(
        result.calls.every(
          (call) =>
            call.method === "GET" && call.authorization === `Bearer ${TOKEN}`,
        ),
      ).toBe(true)
      // Env var values, the analytics token, and the session never appear.
      expectNoSecrets(result.stdout + result.stderr)
      expect(result.stdout).not.toContain('"env_vars"')
      expect(result.stdout).not.toContain('"20"')
      // A build log that echoes credentials is masked before it is printed.
      expect(result.stdout).not.toContain("supersecretvalue123456")
      expect(result.stdout).not.toContain(
        "abcdefghijklmnopqrstuvwxyz0123456789",
      )
      expect(result.stdout).not.toContain("ghp_")
      expect(result.stdout).not.toContain(TOKEN_SHAPED_40)
      expect(result.stdout).toContain("API_TOKEN=[redacted]")
      expect(result.stdout).toContain("Bearer [redacted]:bearer")
      expect(result.stdout).toContain("GITHUB_TOKEN=[redacted]")
      // A git commit hash is not a credential and stays readable.
      expect(result.stdout).toContain(
        "HEAD is now at ad9ccd918a81025731e10e40267e11273a263421",
      )
    } finally {
      cleanup()
    }
  })

  test("--lines raises the bound and text mode labels the log", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }
      const all = await run(
        ["build", "my-site", DEPLOYMENT, "--json", "--lines", "1000"],
        { home, env, routes: okRoutes() },
      )
      expect(all.code).toBe(0)
      expect(all.json.build.log).toMatchObject({
        shownLines: 300,
        totalLines: 300,
        truncated: false,
      })
      expect(all.json.build.log.lines).toHaveLength(300)

      const text = await run(
        ["build", "my-site", DEPLOYMENT, "--lines", "50"],
        { home, env, routes: okRoutes() },
      )
      expect(text.code).toBe(0)
      expect(text.stdout).toContain(
        `${BUILD_LOG_LABEL} — my-site / ${DEPLOYMENT} (via Cloudflare API)`,
      )
      expect(text.stdout).toContain("status: failure")
      expect(text.stdout).toContain(
        "trigger: github:push main@ad9ccd9 — Update index.html",
      )
      expect(text.stdout).toContain(
        "build command: npm run build (root: /, output: build, caching: on)",
      )
      expect(text.stdout).toContain(
        "stages: queued 1s (success) · clone_repo 3s (success) · build 2m 6s (failure) · deploy — (idle)",
      )
      expect(text.stdout).toContain(
        "env vars (names only, values never shown): API_TOKEN (secret_text), NODE_VERSION (plain_text)",
      )
      expect(text.stdout).toContain(
        `${BUILD_LOG_LABEL} — last 50 of 300 lines (truncated; raise --lines up to 2000):`,
      )
      expect(text.stdout).toContain("19:35:29 build step 251")
      expectNoSecrets(text.stdout + text.stderr)
      expect(text.stdout).not.toContain("supersecretvalue123456")
    } finally {
      cleanup()
    }
  })

  test("answers not_found for an unknown deployment without touching stdout", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const result = await run(
        ["build", "my-site", OTHER_DEPLOYMENT, "--json"],
        {
          home,
          env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
          routes: okRoutes(),
        },
      )
      expect(result.code).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.error).toMatchObject({
        code: "not_found",
        httpStatus: 404,
        apiErrors: [{ code: 7000, message: "No route for that URI" }],
      })
      expect(result.error.fix).toContain("deployments")
      expectNoSecrets(result.stderr)
    } finally {
      cleanup()
    }
  })

  test("keeps the build metadata when the build log itself cannot be read", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const routes: Route[] = [
        {
          match: new RegExp(`${deploymentPath()}(\\?|$)`),
          body: { success: true, result: deployment(DEPLOYMENT) },
        },
      ]
      const result = await run(["build", "my-site", DEPLOYMENT, "--json"], {
        home,
        env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
        routes,
      })
      expect(result.code).toBe(1)
      expect(result.error.code).toBe("not_found")
      expect(result.error.message).toContain(
        "the build metadata was read but the build log was not",
      )
      expect(result.error.partial).toMatchObject({
        status: "failure",
        stage: "build",
        buildCommand: "npm run build",
      })
      expectNoSecrets(result.stderr)
    } finally {
      cleanup()
    }
  })
})

describe("ob-pages-logs auth answers", () => {
  test("auth_missing without a token, a session file, or Wrangler", async () => {
    const { home, cleanup } = withHome()
    try {
      const result = await run(["deployments", "my-site"], {
        home,
        routes: okRoutes(),
      })
      expect(result.code).toBe(1)
      expect(result.error).toMatchObject({
        code: "auth_missing",
        authFile: null,
        wranglerChecked: false,
      })
      expect(result.error.fix).toContain("wrangler login")
      expect(result.error.note).toContain("2FA")
      expect(result.error.note).toContain("`wrangler whoami` is the check")
      expect(result.stdout).toBe("")
      expect(result.calls).toHaveLength(0)
    } finally {
      cleanup()
    }
  })

  test("wrangler login is the fix once Wrangler confirms it is not logged in", async () => {
    const { home, cleanup } = withHome()
    try {
      const result = await run(["build", "my-site", DEPLOYMENT], {
        home,
        wrangler: "wrangler",
        onWrangler: () => ({
          ok: false,
          code: 1,
          stdout: "",
          stderr:
            "In a non-interactive environment, it's necessary to set a CLOUDFLARE_API_TOKEN",
          timedOut: false,
        }),
      })
      expect(result.code).toBe(1)
      expect(result.error.code).toBe("auth_missing")
      expect(result.error.wranglerChecked).toBe(true)
      expect(result.error.fix).toContain("`wrangler login`")
      expect(result.wranglerCalls[0]?.argv).toEqual([
        "wrangler",
        "pages",
        "project",
        "list",
      ])
      expect(result.wranglerCalls[0]?.env).toEqual({
        CI: "true",
        WRANGLER_SEND_METRICS: "false",
        NO_COLOR: "1",
      })
      expect(result.calls).toHaveLength(0)
    } finally {
      cleanup()
    }
  })

  test("token_expired for a session file past its expiration, before any request", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth(TOKEN, EARLIER)
      const result = await run(["deployments", "my-site", "--json"], {
        home,
        routes: okRoutes(),
      })
      expect(result.code).toBe(1)
      expect(result.error).toMatchObject({
        code: "token_expired",
        expiresAt: EARLIER,
        wranglerChecked: false,
      })
      expect(result.error.fix).toContain("`wrangler whoami`")
      expect(result.error.note).toContain("2FA")
      expect(result.calls).toHaveLength(0)
      expect(result.stdout).toBe("")
      expectNoSecrets(result.stderr)
    } finally {
      cleanup()
    }
  })

  test("a session with no expiration time counts as expired, like Wrangler", async () => {
    const { home, cleanup } = withHome()
    try {
      const file = join(home, ".config", ".wrangler", "config", "default.toml")
      mkdirSync(join(home, ".config", ".wrangler", "config"), {
        recursive: true,
      })
      writeFileSync(
        file,
        `oauth_token = "${TOKEN}"\nrefresh_token = "${REFRESH}"\n`,
      )
      const store = await readWranglerStore({
        env: { HOME: home },
        now: () => NOW,
      })
      expect(store).toMatchObject({ status: "expired", expiresAt: "", file })
    } finally {
      cleanup()
    }
  })

  test("token_expired stands once Wrangler itself fails to renew the session", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth(TOKEN, EARLIER)
      const result = await run(["deployments", "my-site", "--json"], {
        home,
        wrangler: "/usr/local/bin/wrangler",
        onWrangler: () => ({
          ok: false,
          code: 1,
          stdout: "",
          stderr:
            "✘ [ERROR] Your auth token has expired and could not be refreshed",
          timedOut: false,
        }),
      })
      expect(result.code).toBe(1)
      expect(result.error.code).toBe("token_expired")
      expect(result.error.wranglerChecked).toBe(true)
      expect(result.error.wranglerError).toContain(
        "expired and could not be refreshed",
      )
      expect(result.error.fix).toContain(
        "Wrangler itself could not renew the session",
      )
      expect(result.wranglerCalls[0]?.argv[0]).toBe("/usr/local/bin/wrangler")
      expect(result.calls).toHaveLength(0)
    } finally {
      cleanup()
    }
  })

  test("an expired session is renewed through Wrangler, then the request proceeds", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth(TOKEN, EARLIER)
      const result = await run(["deployments", "my-site", "--json"], {
        home,
        env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
        routes: okRoutes(),
        wrangler: "wrangler",
        onWrangler: () => {
          // Wrangler's own read-only command refreshes the session file.
          writeOAuth(FRESH_TOKEN, LATER)
          return {
            ok: true,
            code: 0,
            stdout: "[]",
            stderr: "",
            timedOut: false,
          }
        },
      })
      expect(result.code).toBe(0)
      expect(result.json.auth).toEqual({
        source: "wrangler_oauth",
        renewed: true,
        expiresAt: LATER,
      })
      expect(result.wranglerCalls).toHaveLength(1)
      expect(result.wranglerCalls[0]?.argv).toEqual([
        "wrangler",
        "pages",
        "project",
        "list",
      ])
      // The session rides only in the request header — never in the child argv or env.
      expect(JSON.stringify(result.wranglerCalls)).not.toContain(TOKEN)
      expect(result.calls[0]?.authorization).toBe(`Bearer ${FRESH_TOKEN}`)
      expectNoSecrets(result.stdout + result.stderr)
    } finally {
      cleanup()
    }
  })

  test("a 401 renews an OAuth session once, then surfaces token_expired", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const rejected = {
        success: false,
        errors: [{ code: 10000, message: "Authentication error" }],
      }
      const renewed = await run(["deployments", "my-site", "--json"], {
        home,
        env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
        routes: [
          {
            match: new RegExp(`${deploymentsPath(ACCOUNT)}\\?`),
            status: 401,
            body: rejected,
          },
        ],
        wrangler: "wrangler",
        onWrangler: () => ({
          ok: false,
          code: 1,
          stdout: "",
          stderr: "not authenticated",
          timedOut: false,
        }),
      })
      expect(renewed.code).toBe(1)
      expect(renewed.error).toMatchObject({
        code: "token_expired",
        httpStatus: 401,
        wranglerChecked: true,
        wranglerError: "not authenticated",
      })
      expect(renewed.wranglerCalls).toHaveLength(1)

      const envToken = await run(["deployments", "my-site", "--json"], {
        home,
        env: {
          CLOUDFLARE_API_TOKEN: "env-token-0123456789abcdefghijklmnop",
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
        },
        routes: [
          {
            match: new RegExp(`${deploymentsPath(ACCOUNT)}\\?`),
            status: 400,
            body: rejected,
          },
        ],
        wrangler: "wrangler",
      })
      expect(envToken.code).toBe(1)
      expect(envToken.error).toMatchObject({
        code: "token_expired",
        httpStatus: 400,
        wranglerChecked: false,
      })
      expect(envToken.error.fix).toContain("invalid, expired, or revoked")
      expect(renewed.error.fix).toContain(
        "Wrangler itself could not renew the session",
      )
      expect(envToken.wranglerCalls).toHaveLength(0)
      expectNoSecrets(renewed.stderr + envToken.stderr)
    } finally {
      cleanup()
    }
  })

  test("a Wrangler that does not answer is reported as not checked", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth(TOKEN, EARLIER)
      const result = await run(["deployments", "my-site"], {
        home,
        wrangler: "wrangler",
        onWrangler: () => ({
          ok: false,
          code: null,
          stdout: "",
          stderr: "",
          timedOut: true,
        }),
      })
      expect(result.code).toBe(1)
      expect(result.error).toMatchObject({
        code: "token_expired",
        wranglerChecked: false,
        wranglerError: "wrangler did not answer in time",
      })
      expect(result.error.reason).toContain("Wrangler did not answer")
      expect(result.error.fix).toContain("`wrangler whoami`")
      expect(result.calls).toHaveLength(0)
    } finally {
      cleanup()
    }
  })

  test("a keyring-encrypted session is unsupported for build, listed through Wrangler for deployments", async () => {
    const { home, cleanup } = withHome()
    try {
      const configDir = join(home, ".config", ".wrangler", "config")
      mkdirSync(configDir, { recursive: true })
      writeFileSync(join(configDir, "default.enc"), "ciphertext")
      const wranglerList = [
        {
          Id: DEPLOYMENT,
          Environment: "Production",
          Branch: "main",
          Source: "ad9ccd9",
          Deployment: `https://${DEPLOYMENT.slice(0, 8)}.my-site.pages.dev`,
          Status: "Failure",
          Build: `https://dash.cloudflare.com/${ACCOUNT}/pages/view/my-site/${DEPLOYMENT}`,
        },
      ]
      const listed = await run(["deployments", "my-site", "--json"], {
        home,
        wrangler: "wrangler",
        onWrangler: (argv) => ({
          ok: true,
          code: 0,
          stdout: argv.includes("project")
            ? "[]"
            : JSON.stringify(wranglerList, null, 2),
          stderr: "",
          timedOut: false,
        }),
      })
      expect(listed.code).toBe(0)
      expect(listed.json).toMatchObject({
        via: "wrangler",
        auth: { source: "wrangler", store: "encrypted", renewed: false },
        account: null,
        count: 1,
      })
      expect(listed.json.deployments[0]).toMatchObject({
        id: DEPLOYMENT,
        created: null,
        environment: "production",
        url: `https://${DEPLOYMENT.slice(0, 8)}.my-site.pages.dev`,
        status: "Failure",
        stage: null,
        trigger: { type: null, branch: "main", commit: "ad9ccd9" },
        buildCommand: null,
        dashboard: `https://dash.cloudflare.com/${ACCOUNT}/pages/view/my-site/${DEPLOYMENT}`,
      })
      expect(listed.json.note).toContain("reports no created time")
      expect(listed.wranglerCalls.map((call) => call.argv.slice(1))).toEqual([
        ["pages", "project", "list"],
        ["pages", "deployment", "list", "--project-name", "my-site", "--json"],
      ])
      expect(listed.calls).toHaveLength(0)

      const built = await run(["build", "my-site", DEPLOYMENT], {
        home,
        wrangler: "wrangler",
        onWrangler: () => ({
          ok: true,
          code: 0,
          stdout: "[]",
          stderr: "",
          timedOut: false,
        }),
      })
      expect(built.code).toBe(1)
      expect(built.error).toMatchObject({
        code: "unsupported",
        reason: "credentials_encrypted",
      })
      expect(built.error.fix).toContain("CLOUDFLARE_API_TOKEN")
      expect(built.wranglerCalls[0]?.argv.slice(1)).toEqual([
        "pages",
        "project",
        "list",
      ])
    } finally {
      cleanup()
    }
  })

  test("a Global API key in the environment is deliberately not handled", async () => {
    const { home, cleanup } = withHome()
    try {
      const result = await run(["deployments", "my-site"], {
        home,
        env: {
          CLOUDFLARE_API_KEY: "global-key-00000000000000000000000000",
          CLOUDFLARE_EMAIL: "user@example.com",
        },
        routes: okRoutes(),
      })
      expect(result.code).toBe(1)
      expect(result.error).toMatchObject({
        code: "unsupported",
        reason: "global_api_key",
      })
      expect(result.calls).toHaveLength(0)
      expect(result.stderr).not.toContain(
        "global-key-00000000000000000000000000",
      )
    } finally {
      cleanup()
    }
  })

  test("HTTP statuses map to typed codes and network failures are named", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }
      const forbidden = await run(["deployments", "my-site"], {
        home,
        env,
        routes: [
          {
            match: /deployments\?/,
            status: 403,
            body: {
              success: false,
              errors: [{ code: 9109, message: "Unauthorized access" }],
            },
          },
        ],
      })
      expect(forbidden.code).toBe(1)
      expect(forbidden.error).toMatchObject({
        code: "http_403",
        httpStatus: 403,
        apiErrors: [{ code: 9109, message: "Unauthorized access" }],
      })
      expect(forbidden.error.fix).toContain("Pages: Read")

      const limited = await run(["deployments", "my-site"], {
        home,
        env,
        routes: [
          {
            match: /deployments\?/,
            status: 429,
            body: { success: false, errors: [] },
          },
        ],
      })
      expect(limited.error).toMatchObject({ code: "http_429", retryable: true })

      const broken = await run(["deployments", "my-site"], {
        home,
        env,
        routes: [
          {
            match: /deployments\?/,
            status: 502,
            body: {
              success: false,
              errors: [{ code: 11000, message: "Workers KV internal error" }],
            },
          },
        ],
      })
      expect(broken.error).toMatchObject({
        code: "http_502",
        retryable: true,
        apiErrors: [{ code: 11000, message: "Workers KV internal error" }],
      })

      const html = await run(["deployments", "my-site"], {
        home,
        env,
        routes: [
          {
            match: /deployments\?/,
            status: 200,
            body: "<html>proxy page</html>",
          },
        ],
      })
      expect(html.error).toMatchObject({ code: "http_200" })
      expect(html.stderr).not.toContain("proxy page")

      const offline = await run(["deployments", "my-site"], {
        home,
        env,
        routes: [
          { match: /deployments\?/, body: new TypeError("Unable to connect") },
        ],
      })
      expect(offline.error).toMatchObject({
        code: "network_error",
        retryable: true,
      })
      expect(offline.stdout).toBe("")
      expectNoSecrets(
        [forbidden, limited, broken, html, offline]
          .map((result) => result.stderr)
          .join(""),
      )
    } finally {
      cleanup()
    }
  })
})

describe("ob-pages-logs functions", () => {
  test("prints only the documented live Functions log one-liner and runs nothing", async () => {
    const { home, cleanup } = withHome()
    try {
      const text = await run(["functions", "my-site"], {
        home,
        routes: okRoutes(),
        wrangler: "wrangler",
      })
      expect(text.code).toBe(0)
      expect(text.stdout).toBe(
        `${FUNCTIONS_LOG_LABEL}: wrangler pages deployment tail --project-name my-site\n` +
          "note: It streams the live deployment's Function invocation logs until stopped — start it with `ob-process start -- wrangler pages deployment tail --project-name my-site` and read it with `ob-process log`. It is not a build log; for a past build use `ob-pages-logs build`.\n",
      )
      const json = await run(["functions", "my-site", "--json"], {
        home,
        routes: okRoutes(),
      })
      expect(json.code).toBe(0)
      expect(json.json).toEqual({
        ok: true,
        verb: "functions",
        project: "my-site",
        readOnly: true,
        ran: false,
        label: FUNCTIONS_LOG_LABEL,
        command: "wrangler pages deployment tail --project-name my-site",
        documentation:
          "https://developers.cloudflare.com/workers/wrangler/commands/pages/",
        note: text.stdout.split("\n")[1]?.slice("note: ".length),
      })
      expect(text.calls).toHaveLength(0)
      expect(json.calls).toHaveLength(0)
      expect(text.wranglerCalls).toHaveLength(0)
    } finally {
      cleanup()
    }
  })
})

describe("ob-pages-logs usage", () => {
  const home = join(tmpdir(), "ob-pages-logs-usage-home")

  test("usage mistakes exit 2 with the usage text and a typed error, calling nothing", async () => {
    const bad: string[][] = [
      [],
      ["bogus"],
      ["deployments"],
      ["deployments", "my-site", "extra"],
      ["deployments", "My_Site"],
      ["deployments", "--json"],
      ["deployments", "my-site", "--limit", "0"],
      ["deployments", "my-site", "--limit", "101"],
      ["deployments", "my-site", "--limit", "abc"],
      ["deployments", "my-site", "--limit"],
      ["deployments", "my-site", "--env", "staging"],
      ["deployments", "my-site", "--nope"],
      ["deployments", "my-site", "--account", "xyz"],
      ["build", "my-site"],
      ["build", "my-site", "not-a-uuid"],
      ["build", "my-site", DEPLOYMENT, "--lines", "2001"],
      ["build", "my-site", DEPLOYMENT, "--lines", "5", "--lines", "6"],
      ["functions", "my-site", "--account", ACCOUNT],
    ]
    for (const args of bad) {
      const result = await run(args, { home, routes: okRoutes() })
      expect(result.code).toBe(2)
      expect(result.stderr).toContain(USAGE)
      expect(result.error.code).toBe("usage")
      expect(result.stdout).toBe("")
      expect(result.calls).toHaveLength(0)
    }
  })

  test("help exits 0 and a non-loopback API override is refused", async () => {
    const helped = await run(["help"], { home })
    expect(helped.code).toBe(0)
    expect(helped.stdout).toBe(`${USAGE}\n`)
    expect((await run(["--help"], { home })).code).toBe(0)
    expect(
      (await run(["deployments", "my-site", "--help"], { home })).code,
    ).toBe(0)
    const redirected = await run(["deployments", "my-site"], {
      home,
      env: { OB_PAGES_LOGS_API_BASE: "https://evil.example/client/v4" },
    })
    expect(redirected.code).toBe(2)
    expect(redirected.error.message).toContain("loopback")
    expect(redirected.calls).toHaveLength(0)
  })

  test("parseArgs accepts the documented forms", () => {
    expect(
      parseArgs([
        "deployments",
        "my-site",
        "--env=preview",
        "--limit=25",
        "--account",
        ACCOUNT,
        "--json",
      ]),
    ).toEqual({
      verb: "deployments",
      project: "my-site",
      env: "preview",
      limit: 25,
      account: ACCOUNT,
      json: true,
    })
    expect(
      parseArgs(["build", "my-site", DEPLOYMENT.toUpperCase(), "--lines", "5"]),
    ).toMatchObject({
      verb: "build",
      deploymentId: DEPLOYMENT.toUpperCase(),
      lines: 5,
      account: null,
      json: false,
    })
    expect(parseArgs(["functions", "my-site"])).toEqual({
      verb: "functions",
      project: "my-site",
      json: false,
    })
  })
})

describe("ob-pages-logs helpers", () => {
  test("parseWranglerAuthToml reads the keys Wrangler writes and ignores the rest", () => {
    expect(
      parseWranglerAuthToml(
        `oauth_token = "cfoat_a\\"b"\nrefresh_token = 'r1'\nexpiration_time = "2026-12-08T12:00:00.123Z"\nscopes = ["a:read", "b:write"] # trailing\napi_token = ""\n[other]\nx = 1\n`,
      ),
    ).toEqual({
      oauthToken: 'cfoat_a"b',
      refreshToken: "r1",
      expirationTime: "2026-12-08T12:00:00.123Z",
      scopes: ["a:read", "b:write"],
      apiToken: null,
    })
    expect(parseWranglerAuthToml("")).toEqual({
      oauthToken: null,
      refreshToken: null,
      expirationTime: null,
      scopes: null,
      apiToken: null,
    })
  })

  test("wranglerConfigDir mirrors Wrangler: legacy home dir, else XDG", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    const statOf =
      (...dirs: string[]) =>
      async (path: string) =>
        dirs.includes(path) ? ("dir" as const) : null
    const fs = (dirs: string[]) => ({
      stat: statOf(...dirs),
      readText: async () => "",
      list: async () => [] as string[],
    })
    try {
      expect(await wranglerConfigDir({ HOME: home }, fs([]))).toBe(
        join(home, ".config", ".wrangler"),
      )
      expect(
        await wranglerConfigDir(
          { HOME: home, XDG_CONFIG_HOME: "/xdg" },
          fs([]),
        ),
      ).toBe(join("/xdg", ".wrangler"))
      expect(
        await wranglerConfigDir({ HOME: home }, fs([join(home, ".wrangler")])),
      ).toBe(join(home, ".wrangler"))
      expect(
        await wranglerConfigDir({}, fs([join(home, ".wrangler")])),
      ).toBeNull()
      writeOAuth(TOKEN, LATER, true)
      // The real filesystem: the legacy directory exists and wins.
      expect(
        await wranglerConfigDir(
          { HOME: home },
          {
            stat: async (path) =>
              statSync(path).isDirectory() ? "dir" : "file",
            readText: async () => "",
            list: async () => [],
          },
        ),
      ).toBe(join(home, ".wrangler"))
    } finally {
      cleanup()
    }
  })

  test("maskSecrets covers the watchdog's secret shapes and spares commit hashes", () => {
    expect(maskSecrets("token: abcdefghijklmnop")).toBe("token: [redacted]")
    expect(maskSecrets("export CF_API_KEY=abcdefgh")).toBe(
      "export CF_API_KEY=[redacted]",
    )
    expect(maskSecrets("password: hunter2")).toBe("password: hunter2")
    expect(maskSecrets(`sk-${"a".repeat(26)}`)).toBe("[redacted]:key")
    expect(maskSecrets("Bearer zzzzzzzzzzzzzzzzzzzzzzzz")).toBe(
      "Bearer [redacted]:bearer",
    )
    expect(
      maskSecrets(
        "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
      ),
    ).toBe("[redacted]:private_key")
    expect(
      maskSecrets(
        "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcde here",
      ),
    ).toBe("jwt [redacted]:jwt here")
    expect(maskSecrets(`cf token ${TOKEN_SHAPED_40}`)).toBe(
      "cf token [redacted]:token",
    )
    expect(maskSecrets("ad9ccd918a81025731e10e40267e11273a263421")).toBe(
      "ad9ccd918a81025731e10e40267e11273a263421",
    )
    expect(maskSecrets("Cloning repository...\nSuccess: Finished")).toBe(
      "Cloning repository...\nSuccess: Finished",
    )
  })

  test("normalizeWranglerDeployments reads the JSON array Wrangler prints", () => {
    expect(
      normalizeWranglerDeployments(
        '[\n  {\n    "Id": "abc",\n    "Status": "Success"\n  }\n]\n',
      ),
    ).toEqual([{ Id: "abc", Status: "Success" }])
    expect(normalizeWranglerDeployments("[]")).toEqual([])
    expect(normalizeWranglerDeployments("")).toEqual([])
    expect(normalizeWranglerDeployments("✘ [ERROR] boom")).toEqual([])
  })
})

describe("ob-pages-logs ships in the image", () => {
  test("the launcher execs the bun script from /opt/open-bot", () => {
    const launcher = readFileSync(
      join(import.meta.dir, "ob-pages-logs.sh"),
      "utf8",
    )
    expect(launcher).toContain('exec bun /opt/open-bot/ob-pages-logs.ts "$@"')
    expect(launcher).not.toContain("curl")
  })

  test("the Dockerfile copies and chmods the launcher and the script like ob-tab-sweep", () => {
    const dockerfile = readFileSync(
      join(ROOT, "images/opencode/Dockerfile"),
      "utf8",
    )
    expect(dockerfile).toContain(
      "COPY scripts/ob-pages-logs.ts /opt/open-bot/ob-pages-logs.ts",
    )
    expect(dockerfile).toContain(
      "COPY scripts/ob-pages-logs.sh /usr/local/bin/ob-pages-logs",
    )
    expect(dockerfile).toContain(
      "/usr/local/bin/ob-tab-sweep /usr/local/bin/ob-pages-logs /opt/open-bot/ob-pages-logs.ts",
    )
    expect(dockerfile).toContain(
      "/opt/image-usr-local/bin/ob-tab-sweep /opt/image-usr-local/bin/ob-pages-logs",
    )
  })

  test("the seed skill teaches the ladder and the build-vs-Functions distinction", () => {
    const skill = readFileSync(
      join(ROOT, "images/opencode/seed/skills/pages-logs/SKILL.md"),
      "utf8",
    )
    expect(skill).toMatch(/^name: pages-logs$/m)
    for (const line of [
      "ob-pages-logs deployments PROJECT",
      "ob-pages-logs build PROJECT DEPLOYMENT_ID",
      "ob-pages-logs functions PROJECT",
      "wrangler pages deployment tail --project-name PROJECT",
      FUNCTIONS_LOG_LABEL,
      "build log",
      "`wrangler whoami` is the check",
      "does **not** prove the",
      "Never run `wrangler auth token`",
    ])
      expect(skill).toContain(line)
  })
})

async function cli(args: string[], env: Record<string, string>) {
  // Async on purpose: a sync spawn would block this process, and the fake API
  // server it talks to lives in this same process.
  const proc = Bun.spawn([process.execPath, script, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

// The end-to-end case spawns the real CLI, whose clock is the real one: a
// fixed "later" expires the moment wall-clock time passes it, so its session
// is minted one hour ahead of now instead. The in-process cases keep their
// fixed times through the injected clock.
const anHourAhead = () => new Date(Date.now() + 3_600_000).toISOString()

describe("ob-pages-logs end to end", () => {
  test("the real CLI sends GET with the session header and prints no token", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    const seen: {
      method: string
      authorization: string | null
      path: string
    }[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        seen.push({
          method: request.method,
          authorization: request.headers.get("authorization"),
          path,
        })
        if (path === "/client/v4/accounts")
          return Response.json({
            success: true,
            result: [{ id: ACCOUNT, name: "Demo Account" }],
          })
        if (path === logsPath()) return Response.json(BUILD_LOG)
        if (path === deploymentPath())
          return Response.json({
            success: true,
            result: deployment(DEPLOYMENT),
          })
        if (path === deploymentsPath(ACCOUNT))
          return Response.json(TWO_DEPLOYMENTS)
        return Response.json(
          {
            success: false,
            errors: [{ code: 7000, message: "No route for that URI" }],
          },
          { status: 404 },
        )
      },
    })
    try {
      writeOAuth(TOKEN, anHourAhead())
      const env = {
        HOME: home,
        PATH: "/usr/bin:/bin",
        OB_PAGES_LOGS_API_BASE: `http://127.0.0.1:${server.port}/client/v4`,
        CLOUDFLARE_API_TOKEN: "",
        CLOUDFLARE_ACCOUNT_ID: "",
      }
      const listed = await cli(["deployments", "my-site", "--json"], env)
      const listedOut = listed.stdout
      const listedErr = listed.stderr
      expect(listed.exitCode).toBe(0)
      expect(JSON.parse(listedOut)).toMatchObject({
        ok: true,
        via: "rest",
        account: ACCOUNT,
        count: 2,
      })
      expect(listedErr).toBe("")
      expectNoSecrets(listedOut + listedErr)

      const built = await cli(
        ["build", "my-site", DEPLOYMENT, "--lines", "10"],
        env,
      )
      const builtOut = built.stdout
      expect(built.exitCode).toBe(0)
      expect(builtOut).toContain(`${BUILD_LOG_LABEL} — last 10 of 300 lines`)
      expectNoSecrets(builtOut + built.stderr)

      expect(seen.length).toBeGreaterThan(3)
      // The server saw the session in the header of GET requests only; the
      // CLI output above carries none of it.
      expect(
        seen.every(
          (call) =>
            call.method === "GET" && call.authorization === `Bearer ${TOKEN}`,
        ),
      ).toBe(true)

      const missing = await cli(["build", "nope", DEPLOYMENT], {
        ...env,
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      })
      expect(missing.exitCode).toBe(1)
      expect(JSON.parse(missing.stderr).error.code).toBe("not_found")

      const usage = await cli([], env)
      expect(usage.exitCode).toBe(2)
    } finally {
      await server.stop(true)
      cleanup()
    }
  })

  test("the real CLI runs Wrangler non-interactively for a session it cannot read", async () => {
    const { home, cleanup } = withHome()
    const bin = join(home, "bin")
    mkdirSync(bin, { recursive: true })
    const argsLog = join(home, "wrangler.args")
    writeFileSync(
      join(bin, "wrangler"),
      `#!/bin/sh
printf '%s\\n' "$@" > "${argsLog}"
printf '[]'
`,
    )
    chmodSync(join(bin, "wrangler"), 0o755)
    const configDir = join(home, ".config", ".wrangler", "config")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "default.enc"), "ciphertext")
    try {
      const result = await cli(["build", "my-site", DEPLOYMENT], {
        HOME: home,
        PATH: `${bin}:/usr/bin:/bin`,
      })
      const stderr = result.stderr
      expect(result.exitCode).toBe(1)
      expect(JSON.parse(stderr).error.code).toBe("unsupported")
      expect(readFileSync(argsLog, "utf8").trim().split("\n")).toEqual([
        "pages",
        "project",
        "list",
      ])
      expectNoSecrets(stderr + result.stdout)
    } finally {
      cleanup()
    }
  })
})

describe("ob-pages-logs stays under the desktop watchdog", () => {
  test("outputs that carry credential-shaped build log lines trip no watchdog rule", async () => {
    const { home, writeOAuth, cleanup } = withHome()
    try {
      writeOAuth()
      const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }
      const outputs = [
        await run(["build", "my-site", DEPLOYMENT, "--json"], {
          home,
          env,
          routes: okRoutes(),
        }),
        await run(["build", "my-site", DEPLOYMENT], {
          home,
          env,
          routes: okRoutes(),
        }),
        await run(["deployments", "my-site"], {
          home,
          env,
          routes: okRoutes(),
        }),
        await run(["deployments", "my-site"], { home, routes: [] }),
        await run(["build", "my-site", DEPLOYMENT], {
          home,
          env,
          routes: [
            {
              match: /deployments\?/,
              status: 403,
              body: {
                success: false,
                errors: [{ code: 9109, message: "Unauthorized access" }],
              },
            },
          ],
        }),
        await run([], { home }),
      ]
      for (const result of outputs) {
        expect(scanExchange(result.stdout, { kind: "tool" }).matches).toEqual(
          [],
        )
        expect(scanExchange(result.stderr, { kind: "tool" }).matches).toEqual(
          [],
        )
      }
    } finally {
      cleanup()
    }
  })

  test("the usage text and the seed skill trip no watchdog rule", () => {
    const skill = readFileSync(
      join(ROOT, "images/opencode/seed/skills/pages-logs/SKILL.md"),
      "utf8",
    )
    expect(scanExchange(USAGE, { kind: "text" }).matches).toEqual([])
    expect(scanExchange(skill, { kind: "text" }).matches).toEqual([])
  })
})

test("every request the suite observed was a GET", () => {
  expect(nonGetRequests).toBe(0)
})

test("a renewal Wrangler wrote to disk counts even when Wrangler then fails", async () => {
  const home = withHome()
  try {
    const file = home.writeOAuth(TOKEN, EARLIER)
    const renewed = wranglerToken("FAKErenewedaccesstoken0123456789abcdef")
    const result = await run(
      ["deployments", "my-site", "--json", "--account", ACCOUNT],
      {
        home: home.home,
        wrangler: "wrangler",
        onWrangler: (_argv, env) => {
          // Wrangler refreshes the session on disk, then cannot pick an
          // account non-interactively and exits non-zero.
          writeFileSync(file, oAuthFile(renewed, LATER))
          expect(env.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT)
          return {
            ok: false,
            code: 1,
            stdout: "",
            stderr: "more than one account available",
            timedOut: false,
          }
        },
        routes: [
          {
            match: new RegExp(`${deploymentsPath(ACCOUNT)}\\?`),
            body: {
              result: [],
              success: true,
              errors: [],
              messages: [],
              result_info: {},
            },
          },
        ],
      },
    )
    expect(result.code).toBe(0)
    expect(result.calls[0]?.authorization).toBe(`Bearer ${renewed}`)
    expect(result.stderr).not.toContain("token_expired")
  } finally {
    home.cleanup()
  }
})
