import { isRunning } from "./docker"
import { names } from "./env"

type Role = "computer" | "opencode"
type Target = { base: string; expiresAt: number }

/** noVNC imports many modules. Serving each one must not repeat desktop boot. */
export class DesktopProxyTargets {
  private ready = new Map<string, Target>()
  private pending = new Map<string, Promise<string>>()

  constructor(private deps: {
    endpoint: (userId: string, role: Role, port: number) => Promise<string>
    probe?: (base: string, role: Role) => Promise<boolean>
    now?: () => number
  }, private ttlMs = 15_000) {}

  private key(userId: string, role: Role, port: number) {
    return `${userId}:${role}:${port}`
  }

  invalidate(userId: string, role: Role, port: number) {
    this.ready.delete(this.key(userId, role, port))
  }

  async get(userId: string, role: Role, port: number, start: () => Promise<unknown>): Promise<string> {
    const key = this.key(userId, role, port)
    const now = this.deps.now ?? Date.now
    const cached = this.ready.get(key)
    if (role === "computer" && cached && cached.expiresAt > now()) return cached.base
    const inflight = this.pending.get(key)
    if (inflight) return inflight
    const job = (async () => {
      let base: string | undefined
      try {
        const candidate = await this.deps.endpoint(userId, role, port)
        const running = this.deps.probe
          ? await this.deps.probe(candidate, role)
          : await this.probe(candidate, role, userId)
        if (running) base = candidate
      } catch { /* A sleeping/crashed container takes the normal wake path. */ }
      if (!base) {
        await start()
        base = await this.deps.endpoint(userId, role, port)
      }
      for (const [id, target] of this.ready) {
        if (target.expiresAt <= now()) this.ready.delete(id)
      }
      this.ready.set(key, { base, expiresAt: now() + this.ttlMs })
      return base
    })().finally(() => this.pending.delete(key))
    this.pending.set(key, job)
    return job
  }

  private async probe(base: string, role: Role, userId: string): Promise<boolean> {
    // A leftover computer sidecar must not hide a stopped agent desktop.
    if (role === "computer" && !(await isRunning(names(userId).opencode))) return false
    const response = await fetch(new URL(role === "computer" ? "/vnc.html" : "/", base), {
      signal: AbortSignal.timeout(1500),
    })
    // Consume the small readiness response so the connection can be reused.
    await response.arrayBuffer()
    return response.ok
  }
}
