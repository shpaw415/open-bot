import type { Db } from "@open-bot/db"
import { sha256 } from "../passwords"
import { desktopCoordinator } from "./coordinator"
import { type DesktopNode, desktopInventory } from "./fleet"
import { type FleetAssets, fleetBrowser } from "./fleet-browser"
import { fleetEvents } from "./fleet-events"
import { desktopHistory } from "./history"
import { fields } from "./operator-files"
import { binding, unavailable } from "./protocol"
import { desktopRoutes } from "./routes"
import type { ScreenSocket } from "./screen-socket"

const lifetime = 15 * 60_000

function denied(status = 403) {
  return new Response(null, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

function sessionHash(req: Request) {
  const cookies = (req.headers.get("cookie") ?? "")
    .split(";")
    .map((item) => item.trim())
    .filter((item) => item.startsWith("ob_session="))
  if (cookies.length !== 1) return null
  const token = cookies[0].slice("ob_session=".length)
  return token ? sha256(token) : null
}

// Only the operator can bind a dashboard login to a reviewed placement.
// Replacing either file retires this listener. No in-process grant refresh.
export function desktopReadGateway(
  db: Db,
  nodes: DesktopNode[],
  approvals: unknown,
  current: () => boolean,
  assets?: FleetAssets,
  claimTurns?: (ids: string[]) => void,
  viewer?: {
    files: ReadonlyMap<string, Uint8Array>
    claim: (ids: string[]) => void
  },
) {
  const { grants, lookup } = desktopInventory(db.placement, nodes)
  if (
    grants.size > 32 ||
    !Array.isArray(approvals) ||
    !approvals.length ||
    approvals.length > grants.size
  )
    throw unavailable()
  if (((claimTurns || viewer) && !assets) || (viewer && claimTurns))
    throw unavailable()
  const screens = new Map<
    string,
    { id: string; thread: string; display: number }
  >()
  const turns = new Map<
    string,
    {
      id: string
      thread: string
      providerID: string
      modelID: string
      textHash: string
    }
  >()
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
    fields(approval, [
      "digest",
      "revision",
      "tokenHash",
      "expiresAt",
      ...(withTurn ? ["turn"] : []),
      ...(withScreen ? ["screen"] : []),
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
    if (withScreen) {
      const screen = approval.screen
      fields(screen, ["id", "thread", "display"])
      if (
        typeof screen.id !== "string" ||
        !/^[a-f0-9]{32}$/.test(screen.id) ||
        typeof screen.thread !== "string" ||
        !/^ses_[\w-]{1,128}$/.test(screen.thread) ||
        expiresAt > now + 300_000
      )
        throw unavailable()
      screens.set(grant.owner, screen)
    }
    if (withTurn) {
      const turn = approval.turn
      fields(turn, ["id", "thread", "providerID", "modelID", "textHash"])
      if (
        typeof turn.id !== "string" ||
        !/^[a-f0-9]{32}$/.test(turn.id) ||
        expiresAt > now + 300_000
      )
        throw unavailable()
      turns.set(grant.owner, turn)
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

  function generationFor(owner: string) {
    const entry = access.get(owner)
    if (retired || !entry) return null
    try {
      const grant = grants.get(entry.digest)
      const row = grant && db.placement.activeByGeneration(grant.generation)
      const user = db.userById(owner)
      const session = db.sessionByHash(entry.tokenHash)
      const team = db.getSetting("team_config")
      const now = Date.now()
      if (
        current() &&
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
        credentials(owner) === entry.credentials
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
      if (
        service !== "chat" &&
        service !== "memory" &&
        !(viewer && service === "screen")
      )
        throw unavailable()
      const peer = lookup(node, digest).routes.get(service)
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
    viewer: viewer?.files,
    prompts: claimTurns ? true : undefined,
  })
  const screen = history.screen
  if (viewer && screen) {
    const ids = new Set<string>()
    for (const [owner, approval] of screens) {
      const generation = generationFor(owner)
      const login = access.get(owner)
      if (!generation || !login || ids.has(approval.id)) throw unavailable()
      ids.add(approval.id)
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
    if (!ids.size) throw unavailable()
    viewer.claim([...ids])
  }
  // An interactive login ends with its hold, even if it has no socket open.
  // Never silently downgrade a stale desktop tab to a read-only session.
  function activeLogin(owner: string) {
    if (!generationFor(owner)) return false
    if (!screens.has(owner) || screen?.activeThread(owner)) return true
    access.delete(owner)
    return false
  }
  if (claimTurns) {
    const ids = new Set<string>()
    for (const [owner, turn] of turns) {
      const generation = generationFor(owner)
      const login = access.get(owner)
      if (!generation || !login || !history.approveTextHash || ids.has(turn.id))
        throw unavailable()
      ids.add(turn.id)
      history.approveTextHash({
        ...turn,
        owner,
        generation,
        tokenHash: login.tokenHash,
      })
    }
    if (!ids.size) throw unavailable()
    // Reserve before listening. A crash or a lost reply cannot rearm a turn.
    claimTurns([...ids])
  }
  const live = fleetEvents(
    history.hub,
    (thread) => !db.sandboxBySession(thread),
  )
  const server = Bun.serve({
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
      const route = assets
        ? fleetBrowser(
            assets,
            entry.browserKey,
            req,
            url,
            origin,
            history.pendingPrompt?.(login.userId),
            screens.get(login.userId)?.thread,
          )
        : { request: req, target: url }
      if (!route) return denied()
      if (route instanceof Response) {
        const view = req.headers.get("x-ob-view")
        if (route.status === 204 && url.pathname === "/fleet/session" && view)
          route.headers.set("x-ob-change", live.pulse(login.userId, view))
        return route
      }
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
  })
  const done = Promise.withResolvers<void>()
  async function close() {
    if (retired) return done.promise
    retired = true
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
  return { port: server.port, close, closed: done.promise }
}
