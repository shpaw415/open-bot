// @deprecated Legacy 1.0.0 helper — for API 1.1.0+ plugins, prefer
// `ctx.openbot` and `hooks` in `definePluginServer(...)` from
// `@open-bot/plugin-server` instead of copying this file.
// Bun page server only. Bundle this module into the server entry before publishing.
type Presence = { online: boolean; connections: number; graceMs: number }
type Hook = {
  event: string
  at: number
  pluginId: string
  presence: Presence
  sessionId?: string
}
type Listener = (event: Hook) => unknown
type Options = { data?: unknown; deferred?: boolean; timeout?: number }
type Result = {
  status: "pending" | "submitted" | "dismissed" | "expired"
  data?: unknown
}
type Patch = {
  badge?: number | string | null
  label?: string
  tooltip?: string
  color?: string
  icon?: string
  progress?: number | null
  active?: boolean
  pulse?: boolean
  visible?: boolean
  disabled?: boolean
  loading?: boolean
  reset?: boolean
}

export function createOpenbot(
  env: Record<string, string | undefined> = process.env,
) {
  const {
    OPEN_BOT_PLUGIN_ID: pluginId,
    OPEN_BOT_PAGE_TOKEN: token,
    OPEN_BOT_PAGE_OWNER_TOKEN: owner,
    OPEN_BOT_CONTROL_URL: base,
  } = env
  async function post<T>(body: object): Promise<T> {
    if (!base || !pluginId || !token)
      throw new Error("Installed page server required")
    const res = await fetch(new URL("/api/plugins/interactions", base), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        "content-type": "application/json",
        "x-open-bot-page-token": token,
      },
      body: JSON.stringify({ ...body, pluginId }),
    })
    const value = (await res.json()) as T & { error?: string }
    if (!res.ok)
      throw new Error(value.error ?? `Interaction HTTP ${res.status}`)
    return value
  }
  const update = (id: string, patch: Patch) =>
    post<{ ok: true }>({ op: "update", id, patch })
  const request = (id: string, { data, timeout, deferred }: Options = {}) =>
    post<{ requestId: string }>({ op: "open", id, data, timeout, deferred })
  const result = (requestId: string) =>
    post<Result>({ op: "result", requestId })
  const listeners = new Map<string, Set<Listener>>()
  const on = (event: string) => (fn: Listener) => {
    const set = listeners.get(event) ?? new Set<Listener>()
    listeners.set(event, set)
    set.add(fn)
    return () => set.delete(fn)
  }
  return {
    modal: {
      request,
      result,
      async open(id: string, options: Options = {}) {
        const { requestId } = await request(id, options)
        const deadline =
          Date.now() +
          (options.timeout ?? (options.deferred ? 86400000 : 300000)) +
          5000
        while (Date.now() <= deadline) {
          const answer = await result(requestId)
          if (answer.status !== "pending") return answer
          await Bun.sleep(1000)
        }
        throw new Error(`Unconfirmed modal result: ${requestId}`)
      },
    },
    fab: {
      update,
      hide: (id: string) => update(id, { visible: false }),
      show: (id: string) => update(id, { visible: true }),
      reset: (id: string) => update(id, { reset: true }),
    },
    user: { presence: () => post<Presence>({ op: "presence" }) },
    onUserLogin: on("user.login"),
    onUserLogout: on("user.logout"),
    onUserOnline: on("user.online"),
    onUserOffline: on("user.offline"),
    onDesktopStart: on("desktop.start"),
    onDesktopStop: on("desktop.stop"),
    onPluginEnable: on("plugin.enable"),
    onPluginDisable: on("plugin.disable"),
    onPluginConfigChanged: on("plugin.configChanged"),
    onThreadCreated: on("thread.created"),
    onSessionIdle: on("session.idle"),
    async handleHook(req: Request) {
      if (req.method !== "POST") return new Response(null, { status: 405 })
      if (
        !pluginId ||
        !owner ||
        !token ||
        req.headers.get("x-open-bot-owner-token") !== owner ||
        req.headers.get("x-open-bot-page-token") !== token
      )
        return new Response(null, { status: 401 })
      const hook = (await req.json().catch(() => null)) as Hook | null
      if (
        !hook ||
        hook.pluginId !== pluginId ||
        typeof hook.event !== "string" ||
        !Number.isFinite(hook.at)
      )
        return new Response(null, { status: 400 })
      for (const fn of listeners.get(hook.event) ?? []) await fn(hook)
      return new Response(null, { status: 204 })
    },
  }
}
export const openbot = createOpenbot()
