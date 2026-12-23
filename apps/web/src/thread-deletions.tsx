import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react"
import { api, ApiHttpError } from "./api"
import { removeScreenOutcome } from "./chat-view"
import type { ConversationStore } from "./conversation-store"
import { writeDraft } from "./draft"
import { forgetManifest } from "./media-manifest"
import { seenThread } from "./notify"
import { readLastChatTarget, writeLastChatTarget } from "./thread-draft-sync"

type Snapshot = {
  id: string
  ids: string[]
  done: number
  failed: string[]
}

type Job = {
  ids: string[]
  done: number
  failed: number
  removed: string[]
}

const idle: Job = { ids: [], done: 0, failed: 0, removed: [] }
const endpoint = "/api/thread-deletions"

const Context = createContext<{
  job: Job
  deleted: { current: Set<string> }
  enqueue: (ids: string[]) => void
  dismiss: () => void
} | null>(null)

export function ThreadDeletionProvider({
  store,
  children,
}: {
  store: ConversationStore
  children: ReactNode
}) {
  const [job, setJob] = useState(idle)
  const deleted = useRef(new Set<string>())
  const submit = useRef<(ids: string[]) => void>(() => {})
  const result = useRef("")
  const rejected = useRef(new Set<string>())
  const dismissedKey = `ob-thread-deletions-dismissed:${store.identity}`

  useEffect(() => {
    let closed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let reading: AbortController | undefined
    let submitting = 0
    let previous: Snapshot | null = null

    function apply(snapshot: Snapshot | null) {
      const removed: string[] = []
      const running = snapshot && snapshot.done < snapshot.ids.length
      result.current = snapshot?.id ?? ""
      if (snapshot) {
        if (rejected.current.size) {
          for (const id of snapshot.ids) rejected.current.delete(id)
        }
        const failed = new Set(snapshot.failed)
        const start = previous?.id === snapshot.id ? previous.done : 0
        // One status read may cover many deletes, including work completed
        // with no dashboard connected. Clean local data only on success.
        for (const id of snapshot.ids.slice(start, snapshot.done)) {
          if (failed.has(id)) continue
          deleted.current.add(id)
          removed.push(id)
          writeDraft(localStorage, id, "")
          removeScreenOutcome(id)
          void store.remove(id)
          forgetManifest(id)
          seenThread(id)
          const last = readLastChatTarget()
          if (last?.kind === "thread" && last.id === id)
            writeLastChatTarget(null)
        }
      }
      previous = snapshot
      let failed = snapshot?.failed.length ?? 0
      try {
        if (localStorage.getItem(dismissedKey) === snapshot?.id) failed = 0
      } catch {}
      setJob({
        ids: running ? snapshot.ids : [],
        done: running ? snapshot.done : 0,
        failed: failed + rejected.current.size,
        removed,
      })
      if (running) timer = setTimeout(refresh, 500)
    }

    async function refresh() {
      if (closed || submitting || reading) return
      clearTimeout(timer)
      const controller = new AbortController()
      reading = controller
      try {
        const response = await api<{ job: Snapshot | null }>(endpoint, {
          signal: controller.signal,
          cache: "no-store",
        })
        if (!controller.signal.aborted) apply(response.job ?? null)
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof ApiHttpError && error.status < 500) return
        timer = setTimeout(refresh, 3000)
      } finally {
        if (reading === controller) reading = undefined
      }
    }

    submit.current = async (ids) => {
      const live = ids.filter((id) => !deleted.current.has(id))
      if (!live.length) return
      // Ignore an older poll once new work is being accepted. The POST
      // belongs to the server even when this provider unmounts.
      reading?.abort()
      reading = undefined
      clearTimeout(timer)
      if (!submitting) rejected.current.clear()
      submitting++
      setJob((current) => ({
        ...current,
        ids: [...new Set([...current.ids, ...live])],
        removed: [],
      }))
      const body = JSON.stringify({ ids: live })
      let accepted: Snapshot | undefined
      try {
        const response = await api<{ job: Snapshot }>(endpoint, {
          method: "POST",
          body,
          keepalive: body.length <= 60_000,
        })
        accepted = response.job
      } catch {
        // Never retry a mutation on an ambiguous network failure.
        for (const id of live) rejected.current.add(id)
      }
      submitting--
      if (closed || submitting) return
      if (accepted) apply(accepted)
      else {
        setJob({ ...idle, failed: rejected.current.size })
        void refresh()
      }
    }
    const resume = () => {
      if (!document.hidden) void refresh()
    }
    void refresh()
    window.addEventListener("online", resume)
    window.addEventListener("pageshow", resume)
    document.addEventListener("visibilitychange", resume)
    return () => {
      closed = true
      reading?.abort()
      clearTimeout(timer)
      window.removeEventListener("online", resume)
      window.removeEventListener("pageshow", resume)
      document.removeEventListener("visibilitychange", resume)
    }
  }, [store, dismissedKey])

  function dismiss() {
    rejected.current.clear()
    try {
      if (result.current) localStorage.setItem(dismissedKey, result.current)
    } catch {}
    setJob(idle)
  }

  return (
    <Context.Provider
      value={{ job, deleted, enqueue: (ids) => submit.current(ids), dismiss }}
    >
      {children}
    </Context.Provider>
  )
}

export function useThreadDeletions() {
  const state = useContext(Context)
  if (!state) throw new Error("thread deletion provider missing")
  return state
}

export function ThreadDeletionStatus({ fr }: { fr: boolean }) {
  const state = useContext(Context)
  if (!state) return null
  const { ids, done, failed } = state.job
  if (ids.length) {
    const label = fr ? "Suppression" : "Deleting"
    const count = `${done}/${ids.length}`
    return (
      <div className="ob-thread-deletion" title={`${label} ${count}`}>
        <CircularProgress size="14px" aria-hidden="true" />
        <span aria-hidden="true" className="ob-thread-deletion-label">
          {label}
        </span>
        <output aria-label={label} aria-atomic="true">
          {count}
        </output>
      </div>
    )
  }
  if (!failed) return null
  const message = fr
    ? `${failed} suppression${failed > 1 ? "s" : ""} en échec`
    : `${failed} deletion${failed > 1 ? "s" : ""} failed`
  return (
    <div className="ob-thread-deletion" role="alert" title={message}>
      <span className="ob-thread-deletion-label">{message}</span>
      <span className="ob-thread-deletion-short">
        {failed} {fr ? (failed > 1 ? "échecs" : "échec") : "failed"}
      </span>
      <button
        type="button"
        aria-label={fr ? "Fermer" : "Dismiss"}
        onClick={state.dismiss}
      >
        ×
      </button>
    </div>
  )
}
