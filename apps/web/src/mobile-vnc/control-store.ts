import { api } from "../api"
import { viewerPathMatches } from "../chrome-profiles"

export type ControlOrigin = "chat" | "desktop" | "attention"
export type ControlOptions = {
  account: string
  sessionId: string
  enabled: boolean
  active: boolean
  origin: ControlOrigin
  stamp?: string
  fr: boolean
  onTaken?: () => void
  onReturned?: (notify: boolean, stamp: string, origin: ControlOrigin) => void
}

type Status = "free" | "acquiring" | "held" | "releasing" | "unknown"
type State = {
  path: string
  root: string
  held: boolean
  driving: boolean
  busy: boolean
  status: Status
  origin: ControlOrigin | "restored"
  error: string
}
const initial: State = {
  path: "",
  root: "",
  held: false,
  driving: false,
  busy: false,
  error: "",
  status: "free",
  origin: "restored",
}
type Receipt = { sessionId: string; path: string; held: boolean }
export type ControlRequest = (
  url: string,
  init: RequestInit,
) => Promise<unknown>

const SCREEN = "/api/desktop/screen"
const HOLD = `${SCREEN}/hold`
const TTL = 20_000
const POLL = 15_000

function validate(value: unknown, frame: boolean, root?: string): Receipt {
  const r = value as Receipt
  if (
    !r ||
    typeof r.sessionId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(r.sessionId) ||
    typeof r.held !== "boolean" ||
    (root !== undefined && r.sessionId !== root) ||
    (frame && !viewerPathMatches(r.path, r.sessionId))
  ) {
    throw new Error("Invalid screen receipt")
  }
  return r
}

type Notice = {
  root: string
  sessionId: string
  result: "unknown" | "held" | "free" | "checking"
}

/**
 * One registry for all workspaces and attention in this dashboard. It outlives
 * individual viewers. A server hold belongs to a root, not to a component or
 * device. A late POST must never be compensated by an unconditional DELETE.
 */
export class ControlRegistry {
  private queues = new Map<string, Promise<void>>()
  private notices: Notice[] = []
  private listeners = new Set<() => void>()
  readonly screens = new Set<ScreenControl>()
  readonly holders = new Map<string, ScreenControl>()
  owner?: ScreenControl
  current = true
  constructor(
    private readonly request: ControlRequest = api,
    readonly now: () => number = () => performance.now(),
  ) {}

  abortTurn(sessionId: string) {
    if (!this.current) return
    void this.request(
      `/api/opencode/session/${encodeURIComponent(sessionId)}/abort`,
      { method: "POST" },
    ).catch(() => {})
  }

  async call(
    url: string,
    id: string,
    method: "GET" | "POST" | "DELETE",
    root?: string,
  ) {
    if (!this.current) throw new Error("Account changed")
    const signal = AbortSignal.timeout(method === "GET" ? 5000 : 30_000)
    const raw = await this.request(
      method === "GET" ? `${url}?sessionId=${encodeURIComponent(id)}` : url,
      {
        method,
        signal,
        cache: "no-store",
        ...(method === "GET"
          ? {}
          : { body: JSON.stringify({ sessionId: id }) }),
      },
    )
    if (signal.aborted || !this.current)
      throw new Error("Expired screen request")
    return validate(raw, url === SCREEN || method === "POST", root)
  }

  // Serialize mutations only after resolving the root. A failed operation
  // must not poison the queue for an explicit recovery.
  run<T>(root: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(root) ?? Promise.resolve()).then(operation)
    const finish = () => {
      if (this.queues.get(root) === tail) this.queues.delete(root)
    }
    const tail = result.then(finish, finish)
    this.queues.set(root, tail)
    return result
  }

  subscribe = (f: () => void) => {
    this.listeners.add(f)
    return () => {
      this.listeners.delete(f)
    }
  }
  snapshot = () => this.notices
  blocked(root: string) {
    return this.notices.some((row) => row.root === root)
  }

  private replace(root: string, row?: Notice) {
    this.notices = this.notices.filter((item) => item.root !== root)
    if (row) this.notices.push(row)
    for (const f of this.listeners) f()
  }
  uncertain(root: string, sessionId: string) {
    this.holders.delete(root)
    this.replace(root, { root, sessionId, result: "unknown" })
    for (const screen of this.screens) screen.unknown(root)
  }
  clear(root: string) {
    this.holders.delete(root)
    this.replace(root)
    for (const screen of this.screens) screen.freed(root)
  }
  resolved(root: string) {
    if (this.blocked(root)) this.replace(root)
  }
  async recover(row: Notice, action: "check" | "return" | "dismiss") {
    if (
      !this.current ||
      !this.notices.includes(row) ||
      row.result === "checking"
    )
      return
    const { root, sessionId } = row
    const checking: Notice = { ...row, result: "checking" }
    this.replace(root, checking)
    await this.run(root, async () => {
      if (!this.notices.includes(checking)) return
      try {
        const first = await this.call(HOLD, sessionId, "GET", root)
        const second = await this.call(HOLD, root, "GET", root)
        if (first.held !== second.held) throw new Error("Unverified hold")
        if (!this.current || !this.notices.includes(checking)) return
        if (action === "dismiss" && row.result === "free" && !first.held) {
          this.clear(root)
          return
        }
        if (action === "return" && row.result === "held" && first.held) {
          const result = await this.call(HOLD, root, "DELETE", root)
          if (result.held) throw new Error("Return unconfirmed")
          this.clear(root)
          return
        }
        this.replace(root, { ...row, result: first.held ? "held" : "free" })
      } catch {
        this.uncertain(root, sessionId)
      }
    })
  }
}

type Acquisition = { origin: ControlOrigin; stamp: string }

export class ScreenControl {
  private state = initial
  private listeners = new Set<() => void>()
  private locks = new Set<() => void>()
  private generation = 0
  private mounted = false
  private accepted?: Acquisition
  private returning?: Promise<boolean>
  private expires = 0
  private watchdog?: ReturnType<typeof setTimeout>
  private poll?: ReturnType<typeof setTimeout>

  constructor(
    readonly registry: ControlRegistry,
    private options: ControlOptions,
  ) {}
  snapshot = () => this.state
  subscribe = (f: () => void) => {
    this.listeners.add(f)
    return () => {
      this.listeners.delete(f)
    }
  }
  onLock = (f: () => void) => {
    this.locks.add(f)
    return () => {
      this.locks.delete(f)
    }
  }
  private patch(next: Partial<State>) {
    this.state = { ...this.state, ...next }
    for (const f of this.listeners) f()
  }
  private current(ticket: number) {
    return this.mounted && this.registry.current && ticket === this.generation
  }
  private message(en: string, fr: string) {
    return this.options.fr ? fr : en
  }
  private unavailable() {
    return this.message(
      "Cannot verify the screen. Try again.",
      "Écran non vérifié. Réessayez.",
    )
  }
  private other() {
    return this.message(
      "Return to the other viewer to release control.",
      "Rendez la main dans l’autre visionneuse.",
    )
  }

  mount() {
    this.mounted = true
    this.registry.screens.add(this)
    if (this.options.active) this.activate()
    // StrictMode rehearses mount and cleanup in the same task. Let an
    // explicit Take supersede the initial read before waking a desktop.
    const ticket = this.generation
    queueMicrotask(() => {
      if (this.current(ticket) && !this.state.busy && !this.state.driving)
        this.refresh()
    })
  }
  update(options: ControlOptions) {
    const prev = this.options
    this.options = options
    if (!this.mounted) return
    if (
      prev.origin === "chat" &&
      (prev.stamp ?? "") !== (options.stamp ?? "") &&
      this.state.status === "acquiring"
    ) {
      // A new request can arrive in the same thread. Retire the old
      // generation, even if its stamp is later restored. A late successful
      // POST must enter recovery, never abort the replacement agent turn.
      this.suspend()
      if (options.active && prev.active && !this.state.path) this.refresh()
    }
    if (prev.origin !== options.origin) {
      // The same Workspace instance can switch surfaces. Invalidate an
      // in-flight Take before it becomes a hold on the wrong tab.
      if (this.accepted?.origin === "desktop") void this.close()
      else this.deactivate()
      if (options.active) {
        this.activate()
        this.refresh()
      }
    } else if (prev.active && !options.active) {
      this.deactivate()
    } else if (!prev.active && options.active) {
      this.activate()
      if (!this.state.busy && !this.state.driving) this.refresh()
    }
  }
  unmount() {
    this.mounted = false
    this.deactivate()
    this.registry.screens.delete(this)
    const root = this.state.root
    if (this.registry.holders.get(root) === this && !this.returning) {
      this.registry.holders.delete(root)
      // Workspace navigation can still explicitly close a Desktop-origin
      // hold in the same commit. Never write from a React cleanup itself.
      queueMicrotask(() => {
        if (
          !this.mounted &&
          this.accepted &&
          !this.returning &&
          this.accepted.origin !== "chat" &&
          !this.registry.holders.has(root)
        ) {
          this.registry.uncertain(root, this.options.sessionId)
        }
      })
    }
  }
  private deactivate() {
    this.suspend()
    if (this.registry.owner === this) this.registry.owner = undefined
  }
  activate = () => {
    if (!this.mounted || !this.registry.current) return
    const prior = this.registry.owner
    if (prior === this || prior?.options.origin === "attention") return
    prior?.suspend()
    this.registry.owner = this
  }
  private visible() {
    return (
      this.mounted &&
      this.options.active &&
      this.registry.current &&
      this.registry.owner === this &&
      (typeof document === "undefined" || !document.hidden)
    )
  }

  private lock() {
    const wasDriving = this.state.driving
    this.expires = 0
    clearTimeout(this.watchdog)
    clearTimeout(this.poll)
    if (wasDriving) {
      for (const f of this.locks) f()
      this.patch({ driving: false })
    }
  }
  suspend = () => {
    ++this.generation
    this.lock()
    if (this.state.busy && !this.returning) {
      this.patch({ busy: false, status: this.state.held ? "held" : "free" })
    }
  }
  canSend = () => {
    if (!this.state.driving || !this.expires) return false
    if (
      !this.visible() ||
      this.registry.holders.get(this.state.root) !== this ||
      this.registry.now() >= this.expires
    ) {
      this.suspend()
      return false
    }
    return true
  }
  private arm(ticket: number, started: number) {
    this.expires = started + TTL
    const remaining = this.expires - this.registry.now()
    if (!this.visible() || remaining <= 0) {
      this.suspend()
      return
    }
    clearTimeout(this.watchdog)
    this.watchdog = setTimeout(() => {
      if (this.current(ticket)) this.suspend()
    }, remaining)
    this.poll = setTimeout(
      async () => {
        if (!this.current(ticket) || !this.canSend()) return
        const started = this.registry.now()
        try {
          const check = await this.registry.call(
            HOLD,
            this.options.sessionId,
            "GET",
            this.state.root,
          )
          if (!this.current(ticket) || !this.canSend()) return
          if (!check.held) {
            // A missing file and a failed server-side file probe look the
            // same. Don't silently hand back a potentially different hold.
            this.registry.uncertain(this.state.root, this.options.sessionId)
            return
          }
          if (this.registry.now() - started >= 5000)
            throw new Error("Stale check")
          this.arm(ticket, started)
        } catch {
          if (this.current(ticket)) this.suspend()
        }
      },
      Math.max(0, remaining - (TTL - POLL)),
    )
    if (!this.state.driving) this.patch({ driving: true })
  }

  unknown(root: string) {
    if (this.state.root !== root) return
    this.suspend()
    this.accepted = undefined
    this.patch({
      origin: "restored",
      status: "unknown",
      busy: false,
      error: this.unavailable(),
    })
  }
  freed(root: string) {
    if (this.state.root !== root) return
    this.suspend()
    this.accepted = undefined
    this.patch({
      status: "free",
      origin: "restored",
      held: false,
      busy: false,
      error: "",
    })
  }

  // Invalidate old viewer input before changing paths, including release
  // and management login. A new binding never conveys control of a screen.
  profileChanged = (root: string, path: string, message: string) => {
    if (
      !this.mounted ||
      !this.registry.current ||
      this.state.held ||
      this.state.busy ||
      (this.state.root || this.options.sessionId) !== root ||
      this.state.path === path ||
      (path && !viewerPathMatches(path, root))
    )
      return
    this.suspend()
    this.patch({ path, root, error: path ? "" : message })
  }

  refresh = () => {
    void this.read("watch")
  }
  take = () => {
    void this.read("take")
  }
  resume = () => {
    void this.read("resume")
  }

  private async read(intent: "watch" | "take" | "resume") {
    if (
      !this.mounted ||
      !this.registry.current ||
      this.returning ||
      this.state.status === "acquiring" ||
      this.state.driving
    )
      return
    if (intent !== "watch") {
      this.activate()
      if (this.registry.owner !== this) return
    }
    const ticket = ++this.generation
    const { sessionId, origin, stamp = "", active } = this.options
    const frame = active || intent !== "watch"
    this.patch({
      busy: true,
      error: "",
      status: intent === "watch" ? this.state.status : "acquiring",
    })
    try {
      await Promise.resolve()
      if (!this.current(ticket)) return
      const screen = frame
        ? await this.registry.call(SCREEN, sessionId, "POST")
        : await this.registry.call(HOLD, sessionId, "GET")
      if (!this.current(ticket)) return
      const root = screen.sessionId
      if (this.state.root && root !== this.state.root)
        throw new Error("Screen changed")
      this.patch({ root, ...(frame ? { path: screen.path } : {}) })
      const finish = (held: boolean, error = "") => {
        this.patch({ held, status: held ? "held" : "free", busy: false, error })
      }
      if (intent === "watch") {
        if (this.registry.blocked(root)) {
          this.unknown(root)
          return
        }
        if (this.accepted && !screen.held) {
          this.registry.uncertain(root, sessionId)
          return
        }
        finish(screen.held)
        return
      }
      await this.registry.run(root, async () => {
        if (!this.current(ticket)) return
        if (!this.visible()) return this.suspend()
        const other = this.registry.holders.get(root)
        if (other && other !== this) return finish(true, this.other())
        const before = this.registry.now()
        const current = await this.registry.call(HOLD, sessionId, "GET", root)
        if (!this.current(ticket)) return
        if (!this.visible()) return this.suspend()
        if (screen.held !== current.held) throw new Error("Hold changed")
        if (current.held) {
          finish(true)
          if (intent === "resume") {
            this.registry.resolved(root)
            this.registry.holders.set(root, this)
            this.arm(ticket, before)
          }
          return
        }
        if (this.state.held || this.accepted) {
          this.registry.uncertain(root, sessionId)
          return
        }
        if (intent !== "take" || this.registry.blocked(root))
          throw new Error("Control unverified")
        const started = this.registry.now()
        try {
          const receipt = await this.registry.call(
            HOLD,
            sessionId,
            "POST",
            root,
          )
          if (
            !receipt.held ||
            !this.current(ticket) ||
            !this.visible() ||
            this.registry.now() - started >= TTL
          ) {
            this.registry.uncertain(root, sessionId)
            return
          }
        } catch {
          this.registry.uncertain(root, sessionId)
          return
        }
        this.accepted = { origin, stamp }
        this.registry.holders.set(root, this)
        this.patch({ origin })
        finish(true)
        this.arm(ticket, started)
        if (origin !== "attention") this.registry.abortTurn(sessionId)
        this.options.onTaken?.()
      })
    } catch {
      if (!this.current(ticket)) return
      this.patch({
        error: this.unavailable(),
        busy: false,
        status: this.state.held ? "held" : "unknown",
      })
    }
  }

  close = (): Promise<boolean> => {
    if (!this.mounted) return Promise.resolve(false)
    this.deactivate()
    if (this.returning) return this.returning
    if (!this.accepted || this.accepted.origin === "chat")
      return Promise.resolve(false)
    return this.release(false)
  }

  /** A same-account thread change can finish a Desktop-origin return
   * after React detached the old controller. UI callbacks cannot. */
  leaveDesktop() {
    if (this.accepted?.origin === "desktop") void this.returnHold(false)
  }

  release = (notify = false): Promise<boolean> => {
    if (!this.mounted) return Promise.resolve(false)
    return this.returnHold(notify)
  }

  private returnHold(notify: boolean): Promise<boolean> {
    if (this.returning) return this.returning
    const { root, held } = this.state
    if (!held || !root || !this.registry.current) return Promise.resolve(false)
    const other = this.registry.holders.get(root)
    if (other && other !== this) {
      this.patch({ error: this.other() })
      return Promise.resolve(false)
    }
    const accepted = this.accepted
    const { sessionId } = this.options
    this.suspend()
    this.patch({ status: "releasing", busy: true })
    this.returning = this.registry
      .run(root, async () => {
        if (!this.registry.current || this.registry.blocked(root)) return false
        try {
          const owner = this.registry.holders.get(root)
          if (owner && owner !== this) {
            this.patch({ status: "held", busy: false, error: this.other() })
            return false
          }
          if (!accepted) {
            const current = await this.registry.call(
              HOLD,
              sessionId,
              "GET",
              root,
            )
            if (!current.held || !this.mounted) throw new Error("Unverified")
          }
          const receipt = await this.registry.call(HOLD, root, "DELETE", root)
          if (receipt.held) throw new Error("Return unconfirmed")
        } catch {
          this.registry.uncertain(root, sessionId)
          return false
        }
        this.registry.clear(root)
        this.accepted = undefined
        if (
          accepted &&
          this.mounted &&
          this.registry.current &&
          accepted.stamp === (this.options.stamp ?? "")
        ) {
          this.options.onReturned?.(
            notify && accepted.origin === "chat",
            accepted.stamp,
            accepted.origin,
          )
        }
        return !!accepted
      })
      .finally(() => {
        this.returning = undefined
        if (this.state.busy) this.patch({ busy: false, status: "unknown" })
      })
    return this.returning
  }
}
