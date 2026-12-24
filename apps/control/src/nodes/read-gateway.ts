import type { Db } from "@open-bot/db"
import { sha256 } from "../passwords"
import { desktopCoordinator } from "./coordinator"
import { type DesktopNode, desktopInventory } from "./fleet"
import { type FleetAssets, fleetBrowser, sessionHash } from "./fleet-browser"
import { fleetEvents } from "./fleet-events"
import {
  type FleetStart,
  type FleetTurn,
  type FollowupFile,
  fleetFollowups,
  validateFleetTurn,
} from "./fleet-followups"
import { fleetReview, type ReviewDraft } from "./fleet-review"
import { desktopHistory } from "./history"
import { fields } from "./operator-files"
import { type PageInstallation, pageInstallationActive } from "./pages"
import { inspectDesktopGrants } from "./preflight"
import { nativePromptTarget, plainPromptEligible } from "./prompts"
import { binding, unavailable } from "./protocol"
import { desktopRoutes } from "./routes"
import { monitorHold } from "./screen-holds"
import type { ScreenSocket } from "./screen-socket"
import { unavailableReport } from "./static-frame"

const lifetime = 15 * 60_000

function denied(status = 403) {
  return new Response(null, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

// Only the operator can bind a dashboard login to a reviewed placement.
// Replacing the inventory or login approvals retires this listener.
export async function desktopReadGateway(
  db: Db,
  nodes: DesktopNode[],
  approvals: unknown,
  current: () => boolean,
  assets?: FleetAssets,
  {
    inspectionSignal,
    separateHosts = false,
    monitorHolds = false,
    claimTurns,
    workspace = false,
    followups = false,
    review,
    viewer,
    apps,
  }: {
    inspectionSignal?: AbortSignal
    separateHosts?: boolean
    monitorHolds?: boolean
    workspace?: boolean
    followups?: boolean
    review?: ReviewDraft
    claimTurns?: (ids: string[]) => void
    viewer?: {
      files: ReadonlyMap<string, Uint8Array>
      claim: (ids: string[]) => void
    }
    apps?: boolean | "interactive"
  } = {},
) {
  const { grants, lookup } = desktopInventory(db.placement, nodes)
  if (
    grants.size > 32 ||
    !Array.isArray(approvals) ||
    !approvals.length ||
    approvals.length > grants.size
  )
    throw unavailable()
  if (
    (apps === "interactive" && (viewer || claimTurns)) ||
    (monitorHolds && !viewer) ||
    (followups && !claimTurns) ||
    (review && (!claimTurns || followups)) ||
    ((claimTurns || viewer || apps) && !assets) ||
    workspace !== Boolean(viewer && claimTurns)
  )
    throw unavailable()
  const reports = new Map<
    string,
    PageInstallation & { sha256: string; scriptSha256?: string }
  >()
  const screens = new Map<
    string,
    { id: string; thread: string; display: number }
  >()
  const turns = new Map<string, FleetStart>()
  const chains = new Map<string, ReturnType<typeof fleetFollowups>>()
  const access = new Map<
    string,
    {
      digest: string
      tokenHash: string
      login: string
      expiresAt: number
      credentials: string
      browserKey: string
    }
  >()
  let retired = false
  const now = Date.now()
  function credentials(owner: string) {
    const desktop = db.desktop(owner)
    if (!desktop?.opencodePassword) throw unavailable()
    return sha256(JSON.stringify([desktop.opencodePassword, desktop.vikingKey]))
  }
  for (const approval of approvals) {
    const withTurn = claimTurns && approval && Object.hasOwn(approval, "turn")
    const withScreen = viewer && approval && Object.hasOwn(approval, "screen")
    const withApp = apps && approval && Object.hasOwn(approval, "app")
    // An interactive desktop is a potential second writer. Keep the prompt
    // pilot exclusive to a different owner, even across different threads.
    if (withTurn && withScreen) throw unavailable()
    fields(approval, [
      "digest",
      "revision",
      "tokenHash",
      "expiresAt",
      ...(withTurn ? ["turn"] : []),
      ...(withTurn && review ? ["liveReview"] : []),
      ...(withScreen ? ["screen"] : []),
      ...(withApp ? ["app"] : []),
    ])
    const { digest, revision, tokenHash, expiresAt } = approval
    const grant = grants.get(digest)
    if (
      !grant ||
      revision !== grant.revision ||
      access.has(grant.owner) ||
      typeof tokenHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(tokenHash) ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + lifetime
    )
      throw unavailable()
    const session = db.sessionByHash(tokenHash)
    if (!session || session.userId !== grant.owner) throw unavailable()
    if (withApp) {
      const app = approval.app
      const react = apps === "interactive" && app && Object.hasOwn(app, "react")
      fields(app, [
        "pluginId",
        "installId",
        "frameRevision",
        "tabId",
        "sha256",
        ...(apps === "interactive" ? ["scriptSha256"] : []),
        ...(react ? ["react"] : []),
      ])
      const { react: pins, ...page } = app
      if (
        !grant.routes.has("page") ||
        expiresAt > now + 300_000 ||
        !Object.values(page).every(
          (value) =>
            typeof value === "string" && value.trim() && value.length <= 128,
        ) ||
        !/^[a-f0-9]{64}$/.test(app.sha256) ||
        (apps === "interactive" && !/^[a-f0-9]{64}$/.test(app.scriptSha256))
      )
        throw unavailable()
      if (react) {
        fields(pins, ["runtimeDigest", "revision", "server"])
        if (
          !Object.values(pins).every(
            (value) =>
              typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
          )
        )
          throw unavailable()
        // The reviewed HTML bytes must match both the installation receipt
        // and the complete response fetched from the assigned node.
        page.reactUi = { runtime: "react-v1", html: page.sha256, ...pins }
      }
      reports.set(grant.owner, page)
    }
    if (withScreen) {
      const screen = approval.screen
      fields(screen, ["id", "thread", "display"])
      if (
        monitorHolds !== grant.routes.has("hold") ||
        typeof screen.id !== "string" ||
        !/^[a-f0-9]{32}$/.test(screen.id) ||
        typeof screen.thread !== "string" ||
        !/^ses_[\w-]{1,124}$/.test(screen.thread) ||
        expiresAt > now + 300_000
      )
        throw unavailable()
      screens.set(grant.owner, screen)
    }
    if (withTurn) {
      if (review && approval.liveReview !== true) throw unavailable()
      const turn = approval.turn
      if (review && turn?.reviewFirst === true) {
        fields(turn, ["id", "thread", "providerID", "modelID", "reviewFirst"])
        if (typeof turn.id !== "string" || !nativePromptTarget(turn))
          throw unavailable()
      } else validateFleetTurn(turn, grant.routes.has("uploads"))
      if (!/^[a-f0-9]{32}$/.test(turn.id) || expiresAt > now + 300_000)
        throw unavailable()
      turns.set(grant.owner, { ...turn })
    }
    access.set(grant.owner, {
      digest,
      tokenHash,
      login: session.id,
      expiresAt: Math.min(expiresAt, session.expiresAt),
      credentials: credentials(grant.owner),
      browserKey: crypto.randomUUID(),
    })
  }

  const holds = new Map<string, () => boolean>()
  function generationFor(owner: string) {
    const entry = access.get(owner)
    if (retired || !entry) return null
    try {
      const grant = grants.get(entry.digest)
      const row = grant && db.placement.activeByGeneration(grant.generation)
      const user = db.userById(owner)
      const session = db.sessionByHash(entry.tokenHash)
      // All services share the login, including final prompt authorization
      // while a turn is in flight. Do not wait for the next browser pulse.
      const report = reports.get(owner)
      const turn = turns.get(owner)
      const team = db.getSetting("team_config")
      const now = Date.now()
      if (
        current() &&
        (holds.get(owner)?.() ?? true) &&
        (chains.get(owner)?.current() ?? true) &&
        (team === null || JSON.parse(team)?.mode === "personal") &&
        session?.id === entry.login &&
        session.userId === owner &&
        session.expiresAt > now &&
        entry.expiresAt > now &&
        user &&
        !user.disabled &&
        !user.mustChangePassword &&
        grant &&
        row &&
        row.revision === grant.revision &&
        binding(row) === entry.digest &&
        row.desired === "running" &&
        row.observed === "running" &&
        credentials(owner) === entry.credentials &&
        (!turn ||
          !("reviewFirst" in turn) ||
          plainPromptEligible(db, { ...turn, owner })) &&
        (!report || pageInstallationActive(db, owner, report))
      )
        return grant.generation
    } catch {
      // A failed authority check permanently withdraws this login.
    }
    access.delete(owner)
    return null
  }
  for (const owner of access.keys())
    if (!generationFor(owner)) throw unavailable()

  const coordinator = desktopCoordinator(db.placement, {
    probeOnly: true,
    approved: (node, digest) => {
      const grant = grants.get(digest)
      return (
        !!grant &&
        node === grant.node &&
        generationFor(grant.owner) === grant.generation
      )
    },
    lifecycle: () => {
      throw unavailable()
    },
    routes: desktopRoutes(db.placement, (node, digest, service) => {
      const grant = lookup(node, digest)
      if (
        service !== "chat" &&
        service !== "memory" &&
        !(service === "uploads" && turns.get(grant.owner)?.attachments) &&
        !(apps && service === "page") &&
        !((viewer || apps) && service === "screen")
      )
        throw unavailable()
      const peer = grant.routes.get(service)
      if (!peer) throw unavailable()
      return peer
    }),
    password(owner, digest) {
      if (access.get(owner)?.digest !== digest || !generationFor(owner))
        throw unavailable()
      const password = db.desktop(owner)?.opencodePassword
      if (!password) throw unavailable()
      return password
    },
  })
  const history = desktopHistory(db, coordinator, generationFor, {
    memory: true,
    pages: apps || undefined,
    viewer: viewer?.files,
    prompts: claimTurns ? true : undefined,
  })
  const pages = history.pages
  if (pages) {
    if (!reports.size) throw unavailable()
    // Four independent readiness passes at most. No lifecycle calls or
    // reservations while any app login is still waiting for its probes.
    const pending = reports.keys()
    async function probe() {
      for (const owner of pending) {
        const generation = generationFor(owner)
        if (!generation) throw unavailable()
        await coordinator.ensure({ owner, generation })
      }
    }
    try {
      await Promise.all(Array.from({ length: 4 }, probe))
    } catch {
      await coordinator.shutdown()
      throw unavailable()
    }
    // Read-only logins can expire or be withdrawn during another owner's
    // probes. Revalidate the complete set before spending any reservations.
    for (const owner of access.keys())
      if (!generationFor(owner)) throw unavailable()
    for (const [owner, report] of reports) {
      const generation = generationFor(owner)
      const login = access.get(owner)
      if (!login || !generation) throw unavailable()
      pages.approve({
        ...report,
        owner,
        generation,
        tokenHash: login.tokenHash,
      })
    }
  }
  const screen = history.screen
  const screenIds = new Set<string>()
  if (viewer) {
    if (!screen || !screens.size) throw unavailable()
    for (const [owner, approval] of screens) {
      const generation = generationFor(owner)
      const login = access.get(owner)
      if (!generation || !login || screenIds.has(approval.id))
        throw unavailable()
      screenIds.add(approval.id)
      screen.approve({
        owner,
        generation,
        tokenHash: login.tokenHash,
        thread: approval.thread,
        display: approval.display,
        // The operator attests one uninterrupted exclusive hold. Withdrawal
        // or replacement of the approval file permanently ends the grant.
        holdId: () => (current() ? approval.id : null),
      })
    }
  }
  // Losing a bound installation or exclusive hold retires that login,
  // including while the user is viewing another tab.
  function activeLogin(owner: string) {
    if (!generationFor(owner)) return false
    if (!screens.has(owner) || screen?.activeThread(owner)) return true
    access.delete(owner)
    return false
  }
  const turnIds = new Set<string>()
  if (claimTurns) {
    if (!turns.size) throw unavailable()
    for (const [owner, turn] of turns) {
      const generation = generationFor(owner)
      const login = access.get(owner)
      if (
        !generation ||
        !login ||
        !history.approveTextHash ||
        turnIds.has(turn.id)
      )
        throw unavailable()
      turnIds.add(turn.id)
      const register = history.approveTextHash
      const approve = (value: FleetTurn) => {
        if (!activeLogin(owner)) throw unavailable()
        register({ ...value, owner, generation, tokenHash: login.tokenHash })
        turns.set(owner, value)
      }
      // Reserve the starting ID even for a draft. Until the operator
      // approves exact text there is no prompt grant or usable send key.
      if ("textHash" in turn) approve(turn)
      if (followups || review) {
        const grant = grants.get(login.digest)
        if (!grant) throw unavailable()
        chains.set(
          owner,
          fleetFollowups(
            turn,
            {
              digest: login.digest,
              revision: grant.revision,
              uploads: grant.routes.has("uploads"),
              tokenHash: login.tokenHash,
            },
            claimTurns,
            approve,
            turnIds,
          ),
        )
      }
    }
  }
  const lifetimeSignal = new AbortController()
  const propose = review && fleetReview(review, lifetimeSignal.signal)
  // Supervision streams must not consume the application route pool.
  const monitors = desktopRoutes(db.placement, (node, digest, service) => {
    const peer = lookup(node, digest).routes.get("hold")
    if (service !== "hold" || !peer) throw unavailable()
    return peer
  })
  function stopMonitoring() {
    lifetimeSignal.abort()
    monitors.shutdown()
  }
  const approvalsCount = approvals.length
  function recheck() {
    if (access.size !== approvalsCount) throw unavailable()
    for (const owner of access.keys())
      if (!activeLogin(owner)) throw unavailable()
  }
  async function start() {
    if (separateHosts) {
      recheck()
      // An unused inventory entry must neither count as another host nor
      // trigger an SSH connection. Recheck every login before claiming IDs.
      const approved = new Map(
        [...grants].filter(
          ([digest, grant]) => access.get(grant.owner)?.digest === digest,
        ),
      )
      const results = await inspectDesktopGrants(
        {
          activeByGeneration: db.placement.activeByGeneration,
          password: (owner) =>
            activeLogin(owner)
              ? (db.desktop(owner)?.opencodePassword ?? null)
              : null,
        },
        approved,
        current,
        true,
        inspectionSignal,
      )
      if (
        results.length !== approvalsCount ||
        results.some((status) => status !== "ready")
      )
        throw unavailable()
      recheck()
    }
    if (monitorHolds) {
      const pending = screens.entries()
      async function supervise() {
        for (const [owner, approval] of pending) {
          const generation = generationFor(owner)
          if (!generation) throw unavailable()
          const stream = await monitors.open({
            owner,
            generation,
            service: "hold",
            authorized: () => activeLogin(owner),
            signal: lifetimeSignal.signal,
          })
          holds.set(
            owner,
            await monitorHold(stream, approval, lifetimeSignal.signal),
          )
        }
      }
      await Promise.all(Array.from({ length: 4 }, supervise))
      recheck()
    }
    // Validate every grant before spending any IDs. Keep receipts even if
    // another claim fails or the listener never opens.
    viewer?.claim([...screenIds])
    claimTurns?.([...turnIds])
    // Durable writes can outlast a login or an exclusive screen hold.
    if (viewer || claimTurns) recheck()
    return Bun.serve(config)
  }
  const live = fleetEvents(
    history.hub,
    (thread) => !db.sandboxBySession(thread),
  )
  const config = {
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 40,
    maxRequestBodySize: 12_000_000,
    development: false,
    error: () => denied(503),
    websocket: {
      data: {} as ScreenSocket,
      maxPayloadLength: 2 * 1024 * 1024,
      backpressureLimit: 2 * 1024 * 1024,
      closeOnBackpressureLimit: true,
      open: (ws) => ws.data.open(ws),
      message: (ws, data) => ws.data.message(data),
      close: (ws) => ws.data.close(),
    },
    async fetch(req, listener) {
      const host = `127.0.0.1:${listener.port}`
      const origin = `http://${host}`
      const url = new URL(req.url)
      if (
        retired ||
        req.headers.get("host") !== host ||
        url.origin !== origin ||
        (!assets && req.headers.get("origin") !== origin) ||
        req.headers.has("authorization")
      )
        return denied()
      if (
        !assets &&
        !url.pathname.startsWith("/api/opencode/") &&
        url.pathname !== "/api/viking/health" &&
        url.pathname !== "/api/companion/context"
      )
        return denied(404)
      const hash = sessionHash(req)
      const login = hash && db.sessionByHash(hash)
      if (!login || !hash) return denied(401)
      const entry = access.get(login.userId)
      if (entry?.tokenHash !== hash || !activeLogin(login.userId))
        return denied()
      if (req.headers.has("upgrade") || url.pathname.startsWith("/desktop/")) {
        if (
          !screen ||
          !screens.has(login.userId) ||
          req.method !== "GET" ||
          (!req.headers.has("upgrade") &&
            (req.headers.get("sec-fetch-site") !== "same-origin" ||
              !/^\/desktop\/view\/(core|vendor)\/.+\.js$/.test(url.pathname) ||
              url.search))
        )
          return denied()
        return screen.serve(req, url, hash, listener.port ?? 0, (data) =>
          listener.upgrade(req, { data }),
        )
      }
      if (pages && url.pathname.startsWith("/api/pages/_frame/")) {
        if (
          req.method !== "GET" ||
          req.headers.get("sec-fetch-site") !== "same-origin" ||
          req.headers.get("sec-fetch-mode") !== "navigate" ||
          req.headers.get("sec-fetch-dest") !== "iframe"
        )
          return denied()
        const frame = await pages.serve(
          req,
          url,
          hash,
          listener.port ?? 0,
          () => {},
        )
        if (!frame.ok) return unavailableReport(req, frame.status)
        // Only this dedicated listener can enable a reviewed script. The
        // page pilot has already verified the complete document and login.
        if (apps === "interactive") {
          const pin = reports.get(login.userId)?.scriptSha256
          if (!pin || !activeLogin(login.userId))
            return unavailableReport(req, 403)
          const digest = Buffer.from(pin, "hex").toString("base64")
          frame.headers.set(
            "content-security-policy",
            `sandbox allow-scripts; default-src 'none'; script-src 'sha256-${digest}'; script-src-attr 'none'; worker-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`,
          )
          frame.headers.set("x-dns-prefetch-control", "off")
        }
        return frame
      }
      const chain = chains.get(login.userId)
      const turn = turns.get(login.userId)
      const pending =
        turn && "reviewFirst" in turn
          ? {
              thread: turn.thread,
              providerID: turn.providerID,
              modelID: turn.modelID,
              reviewFirst: true,
            }
          : turn
            ? history.pendingPrompt?.(login.userId)
            : undefined
      const turnKey = chain?.key()
      const route = assets
        ? fleetBrowser(
            assets,
            entry.browserKey,
            req,
            url,
            origin,
            pending && turnKey
              ? { ...pending, turnKey, liveReview: review ? true : undefined }
              : pending,
            screens.get(login.userId)?.thread,
            reports.get(login.userId),
          )
        : { request: req, target: url }
      if (!route) return denied()
      if (route instanceof Response) {
        if (route.status === 204 && url.pathname === "/fleet/session") {
          chain?.acknowledge(req.headers.get("x-ob-receipt"))
          if (!review && pending && turnKey) {
            route.headers.set("x-ob-turn", turnKey)
            if ("fileCount" in pending && pending.fileCount)
              route.headers.set("x-ob-files", String(pending.fileCount))
          }
          const view = req.headers.get("x-ob-view")
          if (view)
            route.headers.set("x-ob-change", live.pulse(login.userId, view))
        }
        return route
      }
      if (url.pathname === "/fleet/review") {
        const owner = login.userId
        if (!propose || !chain || !turn) return denied()
        return propose(
          req,
          owner,
          turn,
          chain,
          () => activeLogin(owner),
          () => access.delete(owner),
        )
      }
      if (pages && url.pathname === "/fleet/app")
        return pages.serve(
          req,
          route.target,
          hash,
          listener.port ?? 0,
          () => {},
        )
      if (screen && url.pathname === "/fleet/screen")
        return screen.serve(
          req,
          route.target,
          hash,
          listener.port ?? 0,
          () => false,
        )
      const response = await history.serve(
        route.request,
        route.target,
        hash,
        origin,
        () => {},
      )
      if (!activeLogin(login.userId)) return denied()
      if (
        url.pathname === "/fleet/send" &&
        response.status === 204 &&
        chain &&
        turnKey &&
        !req.signal.aborted
      ) {
        const receipt = chain.submitted(turnKey)
        response.headers.set("x-ob-receipt", receipt)
        if (review && chain.canReview(turnKey, receipt))
          response.headers.set("x-ob-can-review", "1")
      }
      const thread = req.headers.get("x-ob-thread")
      if (
        assets &&
        response.ok &&
        url.pathname === "/fleet/messages" &&
        thread &&
        !req.headers.has("x-ob-before") &&
        !req.signal.aborted
      ) {
        const view = live.open(
          {
            kind: "events",
            userId: login.userId,
            sessionTokenHash: hash,
            sessionExpiresAt: entry.expiresAt,
          },
          thread,
        )
        if (view) response.headers.set("x-ob-view", view)
      }
      return response
    },
  } satisfies Bun.Serve.Options<ScreenSocket>
  const server = await start().catch(async () => {
    stopMonitoring()
    await coordinator.shutdown()
    throw unavailable()
  })
  const done = Promise.withResolvers<void>()
  async function close() {
    if (retired) return done.promise
    retired = true
    stopMonitoring()
    clearInterval(timer)
    live.sweep(() => false)
    await Promise.all([server.stop(true), coordinator.shutdown()])
    done.resolve()
  }
  const timer = setInterval(() => {
    for (const owner of access.keys()) activeLogin(owner)
    live.sweep((owner) => access.has(owner))
    if (!access.size) void close()
  }, 500)
  function extend(read: (previous: string) => FollowupFile | null) {
    if (!followups) return
    for (const [owner, chain] of chains) {
      if (!activeLogin(owner)) continue
      try {
        chain.extend(read)
      } catch {
        // A malformed or reused approval retires only this login.
        access.delete(owner)
      }
    }
  }
  return { port: server.port, close, closed: done.promise, extend }
}
