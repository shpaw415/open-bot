import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  MIDDLEWARE_HEADER,
  OWNER_TOKEN_HEADER,
  PAGE_TOKEN_HEADER,
} from "./auth"
import type { PluginConfigDocument } from "./config"
import type { ThreadContext } from "./context"
import {
  createPluginHandler,
  definePluginServer,
  isPluginServerDefinition,
  type PluginHandler,
  type PluginServerDefinition,
  type PluginServerSpec,
} from "./server"

export type HarnessAuthMode = "none" | "page" | "owner" | "hook" | "middleware"

export type HarnessFetchOptions = {
  method?: string
  auth?: HarnessAuthMode
  headers?: Record<string, string>
  body?: unknown
  thread?: ThreadContext
  lang?: string
  contextId?: string
}

export type MockDbHandler = (
  route: "query" | "exec",
  body: Record<string, unknown>,
) => unknown | Promise<unknown>

export type MockInteractionsHandler = (
  body: Record<string, unknown>,
) => unknown | Promise<unknown>

export type CompatCheckResult = {
  name: string
  ok: boolean
  error?: string
}

export interface PluginSelfTestContext {
  readonly pluginId: string
  readonly pageToken: string
  readonly ownerToken: string
  readonly handler: PluginHandler
  fetch(path: string, opts?: HarnessFetchOptions): Promise<Response>
  seedConfig(doc: Partial<PluginConfigDocument>): void
  mockDb(handler: MockDbHandler): void
  mockInteractions(handler: MockInteractionsHandler): void
  assert(condition: unknown, message?: string): void
  assertEqual<T>(actual: T, expected: T, message?: string): void
  check(name: string, fn: () => void | Promise<void>): Promise<void>
}

export type PluginTestHarness = PluginSelfTestContext & {
  readonly checks: readonly CompatCheckResult[]
  readonly tempDir: string
  readonly configPath: string
  readonly dataDir: string
  close(): Promise<void>
}

export type HarnessOptions = {
  pluginId?: string
  env?: Record<string, string | undefined>
  config?: Partial<PluginConfigDocument>
  db?: MockDbHandler
  interactions?: MockInteractionsHandler
  pollIntervalMs?: number
}

export async function createPluginTestHarness(
  specOrDef: PluginServerSpec | PluginServerDefinition,
  opts: HarnessOptions = {},
): Promise<PluginTestHarness> {
  const definition = isPluginServerDefinition(specOrDef)
    ? specOrDef
    : definePluginServer(specOrDef)

  const tempDir = mkdtempSync(join(tmpdir(), "ob-plugin-harness-"))
  const pluginId = opts.pluginId ?? "test-plugin"
  const pageToken =
    opts.env?.OPEN_BOT_PAGE_TOKEN ?? randomBytes(32).toString("hex")
  const ownerToken =
    opts.env?.OPEN_BOT_PAGE_OWNER_TOKEN ?? randomBytes(32).toString("hex")
  const configPath = join(tempDir, `plugin-${pluginId}.json`)
  const dataDir = join(tempDir, "data")

  let dbHandler: MockDbHandler =
    opts.db ??
    ((route) =>
      route === "query"
        ? { columns: [], rows: [] }
        : { seq: 1, results: [{ changes: 0, lastInsertRowid: 0 }] })

  let interactionsHandler: MockInteractionsHandler =
    opts.interactions ??
    ((body) => {
      if (body.op === "presence") {
        return { online: true, connections: 1, graceMs: 60_000 }
      }
      if (body.op === "open") {
        return { requestId: "req-test-1" }
      }
      if (body.op === "result") {
        return { status: "submitted", data: {} }
      }
      return { ok: true }
    })

  const mockFetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url,
    )
    const rawBody = typeof init?.body === "string" ? init.body : "{}"
    const parsed = JSON.parse(rawBody) as Record<string, unknown>
    if (
      url.pathname === "/api/plugins/db/query" ||
      url.pathname === "/api/plugins/db/exec"
    ) {
      const route = url.pathname.endsWith("/query") ? "query" : "exec"
      const result = await dbHandler(route, parsed)
      return result instanceof Response ? result : Response.json(result)
    }
    if (url.pathname === "/api/plugins/interactions") {
      const result = await interactionsHandler(parsed)
      return result instanceof Response ? result : Response.json(result)
    }
    return Response.json(
      { error: `unexpected control request: ${url.pathname}` },
      { status: 404 },
    )
  }) as typeof fetch

  const env: Record<string, string | undefined> = {
    HOME: tempDir,
    DATA_DIR: dataDir,
    NODE_ENV: "production",
    OPEN_BOT_PLUGIN_ID: pluginId,
    OPEN_BOT_CONTROL_URL: "http://control.local",
    OPEN_BOT_PAGE_TOKEN: pageToken,
    OPEN_BOT_PAGE_OWNER_TOKEN: ownerToken,
    ...opts.env,
  }

  // Auto-create a synthetic HTML fixture when spec.ui is declared and
  // OPEN_BOT_PAGE_UI is unset so frozen bundles built with --external=*.html
  // never fail with ENOENT: ./index.html inside harnesses/compat-tests.
  if (definition.spec.ui && !env.OPEN_BOT_PAGE_UI) {
    const syntheticUi = join(tempDir, "ui.html")
    writeFileSync(
      syntheticUi,
      "<!doctype html><html><head><title>compat</title></head><body></body></html>\n",
      "utf8",
    )
    env.OPEN_BOT_PAGE_UI = syntheticUi
  }

  const seedConfig = (doc: Partial<PluginConfigDocument>) => {
    writeFileSync(
      configPath,
      JSON.stringify({
        settings: doc.settings ?? {},
        language: doc.language ?? "en",
        vault: doc.vault ?? {},
      }),
      "utf8",
    )
  }

  if (opts.config) {
    seedConfig(opts.config)
  }

  const handler = await createPluginHandler(definition, {
    env,
    fetchImpl: mockFetch,
    configPath,
    dataDir,
    pollIntervalMs: opts.pollIntervalMs ?? 10,
  })
  await handler.ready

  const checks: CompatCheckResult[] = []

  async function harnessFetch(
    path: string,
    fetchOpts: HarnessFetchOptions = {},
  ): Promise<Response> {
    const method = (fetchOpts.method ?? "GET").toUpperCase()
    const headers = new Headers(fetchOpts.headers)
    const auth = fetchOpts.auth ?? "none"
    if (auth === "page") {
      headers.set(PAGE_TOKEN_HEADER, pageToken)
    } else if (auth === "owner" || auth === "hook") {
      headers.set(PAGE_TOKEN_HEADER, pageToken)
      headers.set(OWNER_TOKEN_HEADER, ownerToken)
    } else if (auth === "middleware") {
      headers.set(PAGE_TOKEN_HEADER, pageToken)
      headers.set(MIDDLEWARE_HEADER, "1")
    }
    if (fetchOpts.lang) headers.set("x-open-bot-language", fetchOpts.lang)
    if (fetchOpts.contextId) {
      headers.set("x-open-bot-context", fetchOpts.contextId)
    }
    if (fetchOpts.thread) {
      headers.set("x-open-bot-thread", fetchOpts.thread.id)
      headers.set(
        "x-open-bot-thread-title",
        encodeURIComponent(fetchOpts.thread.title),
      )
      if (fetchOpts.thread.persona) {
        headers.set(
          "x-open-bot-thread-persona",
          encodeURIComponent(fetchOpts.thread.persona),
        )
      }
      if (fetchOpts.thread.folder) {
        headers.set("x-open-bot-thread-folder-id", fetchOpts.thread.folder.id)
        headers.set(
          "x-open-bot-thread-folder",
          encodeURIComponent(fetchOpts.thread.folder.name),
        )
      }
      if (fetchOpts.thread.project) {
        headers.set("x-open-bot-thread-project", fetchOpts.thread.project.slug)
        headers.set("x-open-bot-thread-project-id", fetchOpts.thread.project.id)
        headers.set(
          "x-open-bot-thread-project-name",
          encodeURIComponent(fetchOpts.thread.project.name),
        )
        headers.set(
          "x-open-bot-thread-project-inherited",
          fetchOpts.thread.project.inherited ? "1" : "0",
        )
      }
    }

    let body: BodyInit | undefined
    if (fetchOpts.body !== undefined) {
      if (
        typeof fetchOpts.body === "string" ||
        fetchOpts.body instanceof Uint8Array
      ) {
        body = fetchOpts.body as BodyInit
      } else {
        if (!headers.has("content-type")) {
          headers.set("content-type", "application/json")
        }
        body = JSON.stringify(fetchOpts.body)
      }
    }

    const url =
      path.startsWith("http://") || path.startsWith("https://")
        ? path
        : `http://plugin.local${path.startsWith("/") ? path : `/${path}`}`
    const req = new Request(url, { method, headers, body })

    // Match Bun.serve static routes (frozen UI GET/HEAD) before falling through to fetch().
    const parsedUrl = new URL(url)
    const staticRoute = Object.hasOwn(handler.routes, parsedUrl.pathname)
      ? (handler.routes[parsedUrl.pathname] as Record<
          string,
          (r: Request) => Response | Promise<Response>
        >)
      : undefined
    if (
      staticRoute &&
      typeof staticRoute === "object" &&
      typeof staticRoute[method] === "function"
    ) {
      return await staticRoute[method](req)
    }

    const res = await handler.fetch(req)
    if (!res) {
      return new Response(null, { status: 101 })
    }
    return res
  }

  function assert(condition: unknown, message = "assertion failed"): void {
    if (!condition) throw new Error(message)
  }

  function assertEqual<T>(actual: T, expected: T, message?: string): void {
    const eq =
      Object.is(actual, expected) ||
      JSON.stringify(actual) === JSON.stringify(expected)
    if (!eq) {
      throw new Error(
        message ??
          `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      )
    }
  }

  async function check(
    name: string,
    fn: () => void | Promise<void>,
  ): Promise<void> {
    try {
      await fn()
      checks.push({ name, ok: true })
    } catch (error) {
      checks.push({
        name,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    pluginId,
    pageToken,
    ownerToken,
    handler,
    checks,
    tempDir,
    configPath,
    dataDir,
    fetch: harnessFetch,
    seedConfig,
    mockDb(fn) {
      dbHandler = fn
    },
    mockInteractions(fn) {
      interactionsHandler = fn
    },
    assert,
    assertEqual,
    check,
    async close() {
      await handler.close()
      rmSync(tempDir, { recursive: true, force: true })
    },
  }
}
