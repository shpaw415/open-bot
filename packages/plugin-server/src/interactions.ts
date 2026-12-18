import type { PluginHookEvent } from "@open-bot/plugin-kit"
import {
  hasHookAuth,
  isConfiguredToken,
  PAGE_TOKEN_HEADER,
  type TokenEnv,
} from "./auth"
import {
  HttpError,
  readBoundedJson,
  type ThreadFolderContext,
  type ThreadProjectContext,
} from "./context"

export type UserPresence = {
  online: boolean
  connections: number
  graceMs: number
}

export type ModalOpenOptions = {
  data?: unknown
  deferred?: boolean
  timeout?: number
  signal?: AbortSignal
}

export type ModalResult = {
  status: "pending" | "submitted" | "dismissed" | "expired"
  data?: unknown
}

export type FabPatch = {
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

export interface OpenBotInteractionsClient {
  modal: {
    request(
      id: string,
      options?: Omit<ModalOpenOptions, "signal">,
    ): Promise<{ requestId: string }>
    result(requestId: string): Promise<ModalResult>
    open(id: string, options?: ModalOpenOptions): Promise<ModalResult>
  }
  fab: {
    update(id: string, patch: FabPatch): Promise<{ ok: true }>
    hide(id: string): Promise<{ ok: true }>
    show(id: string): Promise<{ ok: true }>
    reset(id: string): Promise<{ ok: true }>
  }
  user: {
    presence(): Promise<UserPresence>
  }
}

export type LifecycleHookPayload = {
  event: PluginHookEvent
  at: number
  pluginId: string
  presence: UserPresence
  sessionId?: string
  folder?: ThreadFolderContext | null
  project?: ThreadProjectContext | null
}

export type LifecycleHookHandler<R> = (
  payload: LifecycleHookPayload,
  runtime: R,
) => unknown | Promise<unknown>

export type LifecycleHooks<R> = Partial<
  Record<PluginHookEvent, LifecycleHookHandler<R>>
>

export type OpenBotClientOptions = {
  controlUrl?: string
  pluginId?: string
  pageToken: string
  fetchImpl?: typeof fetch
  shutdownSignal?: AbortSignal
  pollIntervalMs?: number
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms))
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new Error("Modal wait aborted"),
    )
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Modal wait aborted"),
      )
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function combineSignals(
  a?: AbortSignal,
  b?: AbortSignal,
): AbortSignal | undefined {
  if (!a) return b
  if (!b) return a
  return AbortSignal.any([a, b])
}

export function createOpenbotClient(
  opts: OpenBotClientOptions,
): OpenBotInteractionsClient {
  const fetchFn = opts.fetchImpl ?? fetch
  const pollIntervalMs = opts.pollIntervalMs ?? 1000

  async function post<T>(body: object, signal?: AbortSignal): Promise<T> {
    if (
      !opts.controlUrl ||
      !opts.pluginId ||
      !isConfiguredToken(opts.pageToken)
    ) {
      throw new Error("Installed page server required")
    }
    const timeoutSignal = AbortSignal.timeout(10_000)
    const combined = combineSignals(timeoutSignal, signal) ?? timeoutSignal
    const res = await fetchFn(
      new URL("/api/plugins/interactions", opts.controlUrl),
      {
        method: "POST",
        redirect: "error",
        signal: combined,
        headers: {
          "content-type": "application/json",
          [PAGE_TOKEN_HEADER]: opts.pageToken,
        },
        body: JSON.stringify({ ...body, pluginId: opts.pluginId }),
      },
    )
    const value = (await res.json().catch(() => null)) as
      | (T & { error?: string })
      | null
    if (!res.ok || !value) {
      throw new Error(value?.error ?? `Interaction HTTP ${res.status}`)
    }
    return value
  }

  const update = (id: string, patch: FabPatch) =>
    post<{ ok: true }>({ op: "update", id, patch })
  const request = (
    id: string,
    { data, timeout, deferred }: Omit<ModalOpenOptions, "signal"> = {},
    signal?: AbortSignal,
  ) =>
    post<{ requestId: string }>(
      { op: "open", id, data, timeout, deferred },
      signal,
    )
  const result = (requestId: string, signal?: AbortSignal) =>
    post<ModalResult>({ op: "result", requestId }, signal)

  return {
    modal: {
      request: (id, options) => request(id, options),
      result: (requestId: string) => result(requestId),
      async open(id: string, options: ModalOpenOptions = {}) {
        const waitSignal = combineSignals(options.signal, opts.shutdownSignal)
        if (waitSignal?.aborted) {
          throw waitSignal.reason instanceof Error
            ? waitSignal.reason
            : new Error("Modal wait aborted")
        }
        const { requestId } = await request(id, options, waitSignal)
        const deadline =
          Date.now() +
          (options.timeout ?? (options.deferred ? 86_400_000 : 300_000)) +
          5000
        while (Date.now() <= deadline) {
          const answer = await result(requestId, waitSignal)
          if (answer.status !== "pending") return answer
          await abortableSleep(pollIntervalMs, waitSignal)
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
    user: {
      presence: () => post<UserPresence>({ op: "presence" }),
    },
  }
}

const HOOK_BODY_MAX_BYTES = 64 * 1024

export function createHooksRequestHandler<R>(
  hooks: LifecycleHooks<R>,
  tokens: TokenEnv,
  pluginId: string | undefined,
  getRuntime: () => R,
) {
  return async (req: Request): Promise<Response> => {
    if (!pluginId || !hasHookAuth(req, tokens)) {
      return new Response("unauthorized", { status: 401 })
    }
    if (req.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } })
    }
    let body: unknown
    try {
      body = await readBoundedJson(req, HOOK_BODY_MAX_BYTES)
    } catch (error) {
      if (error instanceof HttpError) {
        return Response.json({ error: error.message }, { status: error.status })
      }
      return new Response(null, { status: 400 })
    }
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      (body as Record<string, unknown>).pluginId !== pluginId ||
      typeof (body as Record<string, unknown>).event !== "string" ||
      !Number.isFinite((body as Record<string, unknown>).at)
    ) {
      return new Response(null, { status: 400 })
    }
    const payload = body as LifecycleHookPayload
    const handler = Object.hasOwn(hooks, payload.event)
      ? hooks[payload.event]
      : undefined
    if (handler) {
      await handler(payload, getRuntime())
    }
    return new Response(null, { status: 204 })
  }
}
