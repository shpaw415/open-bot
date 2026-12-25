import type { Db } from "@open-bot/db"
import { type CliId, isCliProviderId } from "./cli-bridge/providers"
import {
  restartOpencode,
  spawnCliLogin,
  spawnLogin,
  syncCliAuth,
} from "./docker"
import { basicOpencodeAuth } from "./effort"
import type { EventHub } from "./events"
import { startLoginBrowser } from "./login-browser"
import {
  createLoginUrlScanner,
  desktopLoginLinks,
  isLocalUrl,
} from "./login-urls"
import { teamMode, teamWriteLocked } from "./team"
import { refreshTeamOpencodeAuth } from "./team-apply"
import { parseTtyControl, ttyExitFrame } from "./tty"

type Socket = Pick<
  Bun.ServerWebSocket<unknown>,
  "send" | "getBufferedAmount" | "close"
>

// Capture only the original login and desktop identities. Deferred restarts
// and Team capture can outlive the interactive terminal.
export function providerLoginAccess(
  db: Db,
  userId: string,
  hash: string,
  token: string,
) {
  return () => {
    try {
      const role = db.desktopAccessRole(userId, hash, token, Date.now())
      return role === "admin" || (role === "user" && !teamWriteLocked(db, role))
    } catch {
      return false
    }
  }
}

type Login = {
  id: string
  userId: string
  hash: string
  current: () => boolean
  provider?: string
  method?: string
  cli?: CliId
  socket?: Socket
  proc?: ReturnType<typeof spawnLogin>
  finishing?: boolean
  stopBrowser?: () => void
  urls: string[]
  flush?: ReturnType<typeof setTimeout>
  timer?: ReturnType<typeof setTimeout>
}

function send(ws: Socket, data: string | Uint8Array) {
  try {
    return (
      ws.getBufferedAmount() + data.length <= 2 * 1024 * 1024 &&
      ws.send(data) !== 0
    )
  } catch {
    return false
  }
}

function close(ws: Socket, code: number) {
  try {
    ws.close(code)
  } catch {}
}

export class ProviderLogins {
  private logins = new Map<string, Login>()
  private browsers = new Set<string>()
  constructor(
    private db: Db,
    private hub: EventHub,
  ) {}

  create(
    userId: string,
    hash: string,
    current: () => boolean,
    provider?: string,
    method?: string,
  ) {
    const id = crypto.randomUUID()
    const login: Login = {
      id,
      userId,
      hash,
      current,
      provider,
      method,
      cli: isCliProviderId(provider) ? provider : undefined,
      urls: [],
    }
    login.timer = setTimeout(() => this.retire(login), 30_000)
    login.timer.unref()
    this.logins.set(id, login)
    return id
  }

  shutdown() {
    for (const login of this.logins.values()) this.retire(login, 1001)
  }

  find(id: string, userId: string, hash: string) {
    const login = this.logins.get(id)
    if (
      !login ||
      login.userId !== userId ||
      login.hash !== hash ||
      !this.live(login)
    )
      return
    return login
  }

  private live(login: Login) {
    if (this.logins.get(login.id) !== login) return false
    if (login.current()) return true
    this.retire(login, 1008)
    return false
  }

  private retire(login: Login, code = 1000) {
    if (!this.logins.delete(login.id)) return
    clearTimeout(login.timer)
    clearTimeout(login.flush)
    login.stopBrowser?.()
    login.proc?.close()
    if (login.socket) close(login.socket, code)
  }

  private publish(login: Login, data: string | Uint8Array) {
    if (login.socket && !send(login.socket, data)) this.retire(login, 1013)
  }

  open(ws: Socket, id: string, cols: number, rows: number) {
    const login = this.logins.get(id)
    if (!login || !this.live(login)) return close(ws, 1008)
    if (login.socket) return close(ws, 1008)
    login.socket = ws
    clearTimeout(login.timer)
    // The terminal and its viewer can both be quiet while waiting for approval.
    login.timer = setInterval(() => this.live(login), 2000)
    login.timer.unref()
    const scanner = createLoginUrlScanner()
    const links = (fresh: string[]) => {
      if (fresh.every(isLocalUrl)) return
      login.urls = scanner.urls().filter((u) => !isLocalUrl(u))
      this.publish(
        login,
        JSON.stringify({
          op: "urls",
          urls: login.urls,
          desktop: desktopLoginLinks(login.urls, login.method, login.provider),
        }),
      )
    }
    const onData = (data: Uint8Array) => {
      if (login.finishing || !this.live(login)) return
      clearTimeout(login.flush)
      links(scanner.push(data))
      if (!this.logins.has(id)) return
      login.flush = setTimeout(() => {
        if (!login.finishing && this.live(login)) links(scanner.flush())
      }, 350)
      login.flush.unref()
      this.publish(login, data)
    }
    try {
      const proc = login.cli
        ? spawnCliLogin(login.userId, login.cli, { cols, rows, onData })
        : spawnLogin(login.userId, {
            provider: login.provider,
            method: login.method,
            cols,
            rows,
            onData,
          })
      if (!this.logins.has(id)) {
        proc.close()
        return
      }
      login.proc = proc
      void proc.exited
        .then((code) => this.finish(login, code))
        .catch(() => this.failed(login))
    } catch {
      this.failed(login)
    }
  }

  private failed(login: Login) {
    if (!this.live(login)) return
    this.publish(login, ttyExitFrame(1, "login unavailable"))
    this.retire(login, 1011)
  }

  write(ws: Socket, id: string, message: string | Buffer) {
    const login = this.logins.get(id)
    if (
      !login?.proc ||
      login.socket !== ws ||
      login.finishing ||
      !this.live(login)
    )
      return
    try {
      if (typeof message !== "string") return login.proc.write(message)
      if (message.length > 256) return this.retire(login, 1009)
      const size = parseTtyControl(message)
      if (size) login.proc.resize(size.cols, size.rows)
    } catch {
      this.failed(login)
    }
  }

  disconnect(ws: Socket, id: string) {
    const login = this.logins.get(id)
    if (login?.socket === ws) this.retire(login)
  }

  async browser(
    login: Login,
    key: string,
    req: Request,
    upgrade: (
      target: string,
      active: () => boolean,
      stop: () => void,
    ) => boolean,
  ) {
    const { userId } = login
    const links = desktopLoginLinks(login.urls, login.method, login.provider)
    const link = Object.keys(links).find((url) => links[url] === key)
    if (!link || !login.socket || login.finishing || !this.live(login))
      return Response.json({ error: "inactive login link" }, { status: 404 })
    const notify = () => {
      if (this.live(login) && !login.finishing)
        this.publish(login, JSON.stringify({ op: "browser-error" }))
    }
    if (this.browsers.has(userId)) {
      notify()
      return Response.json(
        { error: "sign-in browser already open" },
        { status: 409 },
      )
    }
    this.browsers.add(userId)
    const starting = startLoginBrowser(userId, link)
    const stop = () => {
      if (login.stopBrowser !== stop) return
      login.stopBrowser = undefined
      void starting
        .then((view) => view.close())
        .catch(() => {})
        .finally(() => this.browsers.delete(userId))
    }
    login.stopBrowser = stop
    const active = () => login.stopBrowser === stop && this.live(login)
    try {
      const { target } = await starting
      if (!req.signal.aborted && active() && upgrade(target, active, stop))
        return
    } catch {
      // A browser launch error may contain private desktop details.
    }
    stop()
    notify()
    return Response.json(
      { error: "sign-in browser unavailable" },
      { status: 503 },
    )
  }

  private async finish(login: Login, code: number) {
    if (!this.live(login)) return
    login.finishing = true
    clearTimeout(login.flush)
    login.stopBrowser?.()
    let note: string | undefined
    if (code === 0) {
      const { userId, current } = login
      if (login.cli) {
        const row = this.db.desktop(userId)
        if (row)
          await syncCliAuth(
            userId,
            basicOpencodeAuth(row.opencodePassword).authorization,
            current,
          ).catch(() => null)
        if (!this.live(login)) return
      } else if (teamMode(this.db) === "team") {
        // Team writes require a live admin even if the desktop capture
        // has to wait behind another configuration change.
        void refreshTeamOpencodeAuth(this.db, userId, this.hub, {
          authorized: current,
        }).catch(() =>
          console.warn("Team authentication refresh after login failed"),
        )
      }
      try {
        await restartOpencode(userId, { db: this.db, hub: this.hub, current })
      } catch {
        note = "provider saved, but OpenCode did not restart"
      }
    }
    if (!this.live(login)) return
    this.publish(login, ttyExitFrame(code, note))
    this.retire(login)
  }
}
