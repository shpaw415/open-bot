import { useCallback, useEffect, useRef, useState } from "react"
import type {
  DraftFacts,
  DraftLink,
  DraftView,
  InstalledEvidence,
} from "../../../packages/plugin-kit/src/creator-capabilities"
import type { EventStream } from "./hooks"
import { useProjectChanges } from "./ide/project-changes"
import { idleSessionId } from "./notify"

export type CreatorContext = EventStream & {
  account: string
  session: string
  desktop: boolean
}
const endpoint = "/api/plugins/creator-capabilities"
async function get<T>(
  ctx: CreatorContext,
  signal: AbortSignal,
  params: Record<string, string>,
  proof?: string,
): Promise<T> {
  const url = `${endpoint}?${new URLSearchParams({ session: ctx.session, ...params })}`
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    cache: "no-store",
    redirect: "error",
    headers: {
      "x-open-bot-account": ctx.account,
      "x-open-bot-creator": "1",
      ...(proof ? { "x-open-bot-draft": proof } : {}),
    },
  })
  if (!response.ok) throw response.status
  return response.json()
}

function isAccessLoss(e: unknown) {
  return e === 401 || e === 403 || e === 404 || e === 410
}

export function useDraftLinks(ctx: CreatorContext) {
  const [drafts, setDrafts] = useState<DraftLink[]>([])
  const [visible, setVisible] = useState(!document.hidden)
  useEffect(() => {
    const change = () => setVisible(!document.hidden)
    document.addEventListener("visibilitychange", change)
    return () => document.removeEventListener("visibilitychange", change)
  }, [])
  useEffect(() => {
    if (!visible) return
    let controller: AbortController | undefined
    const load = async () => {
      controller?.abort()
      controller = new AbortController()
      const signal = controller.signal
      try {
        const data = await get<{ drafts: DraftLink[] }>(ctx, signal, {})
        if (!signal.aborted)
          setDrafts(Array.isArray(data.drafts) ? data.drafts : [])
      } catch (e) {
        if (!signal.aborted && isAccessLoss(e)) setDrafts([])
      }
    }
    const off = ctx.subscribe((e) => {
      if (
        e.type === "plugin.creator.changed" &&
        (e.properties as { session?: string })?.session === ctx.session
      )
        void load()
    })
    void load()
    return () => {
      off()
      controller?.abort()
    }
  }, [ctx, visible])
  useEffect(() => {
    if (!drafts.length) return
    const wait = Math.min(...drafts.map((d) => d.expires)) - Date.now()
    const timer = setTimeout(
      () => setDrafts((list) => list.filter((d) => d.expires > Date.now())),
      Math.min(wait, 2147483647),
    )
    return () => clearTimeout(timer)
  }, [drafts])
  return { drafts, visible }
}

export function useDraftView(
  ctx: CreatorContext,
  draft: DraftLink,
  visible: boolean,
) {
  const [reading, setReading] = useState<{
    id: string
    view: DraftView | null
    state: "loading" | "ready" | "unavailable" | "broken" | "relink"
  }>()
  // Keep the trigger and dialog mounted while changing drafts. A previous
  // checkout's facts disappear before the effect for the new one runs.
  const current = reading?.id === draft.id ? reading : undefined
  const refresh = useRef(() => {})
  const watching = visible && ctx.live
  const clear = useCallback(() => {
    setReading({ id: draft.id, view: null, state: "relink" })
  }, [draft.id])
  useEffect(() => {
    if (!watching) return
    const controller = new AbortController()
    const { signal } = controller
    let running = false,
      dirty = false
    function pending(state: "loading" | "broken" | "unavailable") {
      setReading((old) => ({
        id: draft.id,
        view: old?.id === draft.id ? old.view : null,
        state,
      }))
    }
    async function fetchDraft() {
      if (signal.aborted) return
      if (running) {
        dirty = true
        return
      }
      running = true
      pending("loading")
      do {
        dirty = false
        try {
          const next = await get<DraftView>(ctx, signal, { draft: draft.id })
          if (signal.aborted || dirty) continue
          if (!next?.facts?.plugin) throw Error()
          setReading({ id: draft.id, view: next, state: "ready" })
        } catch (e) {
          if (signal.aborted) break
          if (isAccessLoss(e)) {
            clear()
            break
          }
          if (!dirty) pending(e === 422 ? "broken" : "unavailable")
        }
      } while (dirty && !signal.aborted)
      running = false
    }
    refresh.current = () => void fetchDraft()
    const off = ctx.subscribe((e) => {
      if (idleSessionId(e) === ctx.session) refresh.current()
    })
    refresh.current()
    return () => {
      controller.abort()
      off()
      refresh.current = () => {}
    }
  }, [watching, ctx, draft.id, clear])
  useProjectChanges(
    `/home/agent/plugins-create/${draft.slug}`,
    watching ? ctx.subscribe : undefined,
    async () => refresh.current(),
  )
  return {
    view: current?.view ?? null,
    clear,
    state: watching
      ? (current?.state ?? ("loading" as const))
      : ("unavailable" as const),
    refresh: () => refresh.current(),
  }
}

type History = {
  proof: string
  access: DraftFacts
  intents: DraftFacts | null
  complete: Pick<DraftView, "checked" | "facts"> | null
}

function comparable(previous: History | undefined, view: DraftView | null) {
  if (!previous || !view || previous.access.plugin !== view.facts.plugin) return
  if (previous.proof === view.proof) return previous
  // The proof and opaque revisions share a process-local key. After a
  // controller restart only visible scope names and counts are comparable.
  return {
    ...previous,
    proof: view.proof,
    access: { ...previous.access, revisions: view.facts.revisions },
  }
}

// The manifest and the source scan can succeed independently. Closing on
// partial source can acknowledge access, but must not discard intent history.
export function useDraftHistory(
  drafts: DraftLink[],
  id: string,
  view: DraftView | null,
  state: ReturnType<typeof useDraftView>["state"],
) {
  const [history, setHistory] = useState(new Map<string, History>())
  const prior = comparable(history.get(id), view)
  useEffect(() => {
    setHistory((old) => {
      const next = new Map(old)
      for (const key of old.keys())
        if (!drafts.some((d) => d.id === key)) next.delete(key)
      if (state === "relink") next.delete(id)
      else if (state === "ready" && view) {
        const same = comparable(old.get(id), view)
        const complete = view.facts.partial ? (same?.complete ?? null) : view
        next.set(id, {
          proof: view.proof,
          access: same?.access ?? view.facts,
          intents: same?.intents ?? complete?.facts ?? null,
          complete,
        })
      }
      return next
    })
  }, [drafts, id, view, state])
  function acknowledge() {
    if (view && state === "ready" && prior)
      setHistory((old) =>
        new Map(old).set(id, {
          ...prior,
          access: view.facts,
          intents: view.facts.partial ? prior.intents : view.facts,
        }),
      )
  }
  return { prior, acknowledge }
}

// Provider and service revocation must invalidate already displayed grants.
// Renew separately from the draft, without scanning source or probing a provider.
export function useInstalledEvidence(
  ctx: CreatorContext,
  id: string,
  view: DraftView,
  clear: () => void,
) {
  const [current, setCurrent] = useState<InstalledEvidence | null | undefined>()
  const plugin = view.facts.plugin,
    proof = view.proof
  useEffect(() => {
    setCurrent(undefined)
    if (!ctx.live || !plugin || !proof) return
    let controller: AbortController | undefined
    let expiry: ReturnType<typeof setTimeout>
    const renew = async (invalidate: boolean) => {
      if (invalidate) setCurrent(undefined)
      controller?.abort()
      controller = new AbortController()
      const { signal } = controller
      const start = Date.now()
      try {
        const data = await get<{ installed: InstalledEvidence | null }>(
          ctx,
          signal,
          { draft: id, installed: plugin },
          proof,
        )
        if (signal.aborted) return
        const ttl = 30000 - (Date.now() - start)
        if (ttl <= 0 || (data.installed && data.installed.plugin !== plugin))
          throw Error()
        clearTimeout(expiry)
        expiry = setTimeout(() => setCurrent(undefined), ttl)
        setCurrent(data.installed)
      } catch (e) {
        if (signal.aborted) return
        setCurrent(undefined)
        if (isAccessLoss(e)) clear()
      }
    }
    const off = ctx.subscribe((e) => {
      if (e.type === "plugins.changed" || e.type === "plugin.grants.changed")
        void renew(true)
    })
    const timer = setInterval(() => void renew(false), 20000)
    void renew(true)
    return () => {
      controller?.abort()
      clearTimeout(expiry)
      clearInterval(timer)
      off()
    }
  }, [ctx, id, plugin, proof, clear])
  return ctx.live && (!current || current.plugin === plugin)
    ? current
    : undefined
}
