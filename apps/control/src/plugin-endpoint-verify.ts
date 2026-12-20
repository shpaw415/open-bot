import type { Db, InstalledPlugin } from "@open-bot/db"
import { type PluginManifest, isPublicRoutePattern } from "@open-bot/plugin-kit"
import { httpErrorResponse } from "./http-error"
import { uiBuildId } from "./plugin-pages"
import { handlePluginWebhook } from "./plugin-webhooks"
import { redactSecrets } from "./watchdog-rules"

// `ob-plugin endpoint <id> --verify` (#416, #417, #403): one answer that says
// whether the public endpoint is reached the way this control plane answers
// it. The reports behind it — a route that 404s from the internet and works
// internally, a 405 on the first GET of a cold wake — all pointed at what
// sits in front of the instance (a proxy storing an old 404, a second control
// plane), and nothing could tell that from a plugin's own bug in one step.
// So the control plane does what a person would: it reads the dashboard
// build through the public origin and compares it with its own (another
// build means the origin routes to another installation), then asks the
// plugin's first public route twice — once through its own handler, once
// through the public origin — and prints the two statuses side by side. The
// answer never carries a secret: a secured install's secret is sent through
// the public origin only once that origin is proven to be this instance.

export const ENDPOINT_VERIFY_BUILD_TIMEOUT_MS = 5_000
export const ENDPOINT_VERIFY_ROUTE_TIMEOUT_MS = 20_000

// The route `--verify` asks for: the first exact entry of the manifest's
// publicRoutes, since a wildcard stands for many paths and none in
// particular. An absent list keeps every route public, and "/" is the one
// route every page server has. A list of wildcards only answers null, and
// the caller says so rather than guessing a path.
export function verifyRoute(manifest: PluginManifest): string | null {
  const routes = manifest.dashboard?.pages?.publicRoutes
  if (routes === undefined) return "/"
  return (
    routes.find(
      (route) => isPublicRoutePattern(route) && !route.endsWith("/*"),
    ) ?? null
  )
}

export type EndpointVerify = {
  pluginId: string
  publicOrigin: string
  build: {
    matches: boolean
    local: string
    public: string | null
    error?: string
  }
  route: string | null
  internal: { status: number } | null
  public: { status: number } | null
  ok: boolean
  notes: string[]
}

export type EndpointVerifyInput = {
  db: Db
  row: InstalledPlugin
  // As the endpoint route resolves it: the admin's setting, else the env.
  publicOrigin: string
  localBuild?: string
  // The two ways out of the control plane; tests stub them.
  fetch?: typeof fetch
  internal?: (route: string) => Promise<Response | undefined>
  timeouts?: { build?: number; route?: number }
}

const seconds = (ms: number) =>
  ms < 1000 ? `${ms}ms` : `${Math.round(ms / 1000)}s`

// What went wrong with a request, in one line an agent can act on: a
// timeout by name, anything else by its own words (scrubbed — the answer
// reaches a prompt).
function requestFailure(error: unknown, budget: number) {
  const name = error instanceof Error ? error.name : ""
  if (name === "TimeoutError" || name === "AbortError") {
    return `did not answer within ${seconds(budget)}`
  }
  const message = error instanceof Error ? error.message : String(error)
  return `could not be reached (${redactSecrets(message).slice(0, 160)})`
}

// Runs `work` under `budget`: null when the budget ends first. The work
// itself is not stopped — a desktop wake or a page-server start it began
// goes on, and the next run finds it done. A work that fails after the
// budget is still handled here, never an unhandled rejection.
async function within<T>(
  budget: number,
  work: Promise<T>,
): Promise<{ value: T } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const settled = work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budget)
  })
  try {
    const outcome = await Promise.race([settled, expired])
    if (outcome === null) return null
    if ("error" in outcome) throw outcome.error
    return { value: outcome.value }
  } finally {
    clearTimeout(timer)
  }
}

// The control plane's own request: the same handler the public path runs,
// in-process — never a hop through the public origin, which is the thing
// being checked. A GET carries no upgrade, so no upgrade server is needed.
// The body is released at once: only the status is read.
export function internalPluginHit(
  db: Db,
  row: InstalledPlugin,
  route: string,
): Promise<Response | undefined> {
  const url = new URL(
    `http://control.invalid/hooks/${row.userId}/${row.pluginId}${route}`,
  )
  const headers: Record<string, string> = {}
  if (row.webhookToken) {
    headers["x-open-bot-webhook-secret"] = row.webhookToken
  }
  return handlePluginWebhook(
    new Request(url.toString(), { headers }),
    url,
    db,
    { upgrade: () => false },
  )
    .then((res) => {
      void res?.body?.cancel().catch(() => {})
      return res
    })
    .catch((error: unknown) => {
      // The errors the public path answers (a start still booting, a body
      // too large) answer here too, as the same status.
      const res = httpErrorResponse(error)
      void res.body?.cancel().catch(() => {})
      return res
    })
}

export async function verifyPluginEndpoint(
  input: EndpointVerifyInput,
): Promise<EndpointVerify> {
  const { db, row, publicOrigin } = input
  const fetchImpl = input.fetch ?? fetch
  const timeouts = {
    build: input.timeouts?.build ?? ENDPOINT_VERIFY_BUILD_TIMEOUT_MS,
    route: input.timeouts?.route ?? ENDPOINT_VERIFY_ROUTE_TIMEOUT_MS,
  }
  const manifest = row.manifest as PluginManifest
  const notes: string[] = []
  const route = verifyRoute(manifest)
  const local = input.localBuild ?? uiBuildId()
  const build: EndpointVerify["build"] = {
    matches: false,
    local,
    public: null,
  }
  if (!publicOrigin) {
    build.error = "no public origin is configured"
    notes.push(
      "no public origin is configured, so nothing was requested through the internet — set the origin on the dashboard Plugins tab (admin) or OPEN_BOT_PUBLIC_URL on the control plane, then verify again",
    )
  } else {
    try {
      const res = await fetchImpl(`${publicOrigin}/api/build`, {
        signal: AbortSignal.timeout(timeouts.build),
        redirect: "manual",
      })
      const body = (await res.json().catch(() => null)) as {
        build?: unknown
      } | null
      if (!res.ok || typeof body?.build !== "string") {
        build.error = `/api/build answered ${res.status} with no build id`
      } else {
        build.public = body.build
        build.matches = body.build === local
      }
    } catch (error) {
      build.error = `/api/build ${requestFailure(error, timeouts.build)}`
    }
    if (build.matches) {
      // Nothing to say: the origin is this instance.
    } else if (build.public !== null) {
      notes.push(
        `the public origin serves another installation's dashboard build (${build.public}; this control plane is ${local}) — it routes to another open-bot: keep one control plane behind it and point the origin at this one, then verify again`,
      )
    } else {
      notes.push(
        `this control plane could not be recognised through the public origin: ${build.error} — check that the origin reaches this instance`,
      )
    }
  }

  // The control plane's own request runs first, so a cold start — a wake, a
  // page-server boot — is paid there, and the public request measures a
  // warm server: the two statuses then differ only by what sits between.
  let internal: EndpointVerify["internal"] = null
  if (route === null) {
    notes.push(
      'publicRoutes lists no exact route, so no route was requested — verify asks for the first exact entry ("/api/info"); ask for a wildcard route by hand with curl -i on the endpoint URL followed by the path',
    )
  } else {
    const hit = input.internal ?? ((path) => internalPluginHit(db, row, path))
    const answer = await within(timeouts.route, hit(route))
    if (answer?.value) internal = { status: answer.value.status }
    else {
      notes.push(
        `the control plane's own request for ${route} did not answer within ${seconds(timeouts.route)} — the desktop may be waking or the page server starting; run verify again`,
      )
    }
  }

  let publicHit: EndpointVerify["public"] = null
  if (route !== null && publicOrigin) {
    // A secured install's secret goes through the public origin only once
    // that origin is proven to be this instance: the mismatch above is
    // exactly the case where it would reach someone else's.
    if (row.webhookToken && !build.matches) {
      notes.push(
        "the public request was skipped: this install is secured, and its secret is not sent to an origin that was not proven to be this instance — fix the origin, then verify again",
      )
    } else {
      const headers: Record<string, string> = {}
      if (row.webhookToken) {
        headers["x-open-bot-webhook-secret"] = row.webhookToken
      }
      try {
        const res = await fetchImpl(
          `${publicOrigin}/hooks/${row.userId}/${row.pluginId}${route}`,
          {
            headers,
            signal: AbortSignal.timeout(timeouts.route),
            redirect: "manual",
          },
        )
        void res.body?.cancel().catch(() => {})
        publicHit = { status: res.status }
      } catch (error) {
        notes.push(
          `the public origin ${requestFailure(error, timeouts.route)} on ${route}`,
        )
      }
    }
  }

  if (internal && publicHit) {
    if (internal.status !== publicHit.status) {
      notes.push(
        `the public origin answers ${publicHit.status} where this control plane answers ${internal.status} — something in front of the instance is storing or rewriting /hooks answers: disable its cache for /hooks/ (at least for non-2xx answers), keep one control plane behind it, purge it, then verify again`,
      )
    } else if (internal.status >= 400) {
      notes.push(
        `both paths answer ${internal.status}: the route itself is refused here — check that ${route} is in dashboard.pages.publicRoutes and that the page server serves it (the same answer from both sides says the edge is not the cause)`,
      )
    }
  }
  const ok =
    build.matches &&
    internal !== null &&
    publicHit !== null &&
    internal.status === publicHit.status &&
    internal.status < 400
  return {
    pluginId: row.pluginId,
    publicOrigin,
    build,
    route,
    internal,
    public: publicHit,
    ok,
    notes,
  }
}
