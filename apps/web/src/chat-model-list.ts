import { useEffect, useReducer, useRef, useState } from "react"
import { api, ApiHttpError, fetchTeamAdmin } from "./api"
import { useEventStream } from "./hooks"

type Model = {
  providerID: string
  modelID: string
  name?: string
  deprecated?: boolean
  variants?: string[]
}

// CLI bridge logins never leave the admin's desktop.
const desktopOnly = new Set(["claude-code", "muse-code", "antigravity", "codex"])

async function sharedProviders() {
  const { keys, catalog, opencodeAuth, openaiOauth } = await fetchTeamAdmin()
  if (!opencodeAuth || !keys) return null // Older control plane
  const ids = new Set(opencodeAuth.providers)
  if (openaiOauth?.connected) ids.add("openai")
  for (const key of keys) {
    if (key.hasKey && (!catalog || catalog.some((entry) => entry.id === key.slug && entry.chatProvider)))
      ids.add(key.slug)
  }
  return ids
}

async function readModels(shared: boolean, wake: boolean) {
  const body = await api<{ models: Model[]; connected?: string[] }>(
    wake ? "/api/models" : "/api/models?passive=1",
  )
  if (!Array.isArray(body.models)) throw new Error("Invalid model list")
  const allowed = shared ? await sharedProviders() : null
  return body.models.filter(({ providerID, modelID }) =>
    providerID && modelID && (!body.connected || body.connected.includes(providerID)) &&
    (!shared || (!desktopOnly.has(providerID) && (!allowed || allowed.has(providerID)))),
  )
}

export function useChatModelList(shared = false) {
  const { subscribe, reconnects } = useEventStream(true)
  const [revision, refresh] = useReducer((n: number) => n + 1, 0)
  const manual = useRef(false)
  const [paused, setPaused] = useState(false)
  const [models, setModels] = useState<Model[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  useEffect(() => subscribe(({ type }) => {
    if (type === "models.changed" || type === "team.changed" || type === "opencode.up") refresh()
  }), [subscribe])

  useEffect(() => {
    const resume = () => { if (!document.hidden) refresh() }
    document.addEventListener("visibilitychange", resume)
    window.addEventListener("online", resume)
    window.addEventListener("pageshow", resume)
    return () => {
      document.removeEventListener("visibilitychange", resume)
      window.removeEventListener("online", resume)
      window.removeEventListener("pageshow", resume)
    }
  }, [])

  useEffect(() => {
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    async function load(wake: boolean, attempt = 0) {
      if (!wake && document.hidden) return
      setLoading(true)
      try {
        const next = await readModels(shared, wake)
        if (!current) return
        setPaused(false)
        setModels(next)
        setError("")
      } catch (cause) {
        if (!current) return
        if (cause instanceof ApiHttpError && cause.body.error === "desktop_asleep") {
          setPaused(true)
          setError("")
          if (cause.body.phase === "starting" && attempt < 4) retry(attempt)
          return
        }
        setError(cause instanceof Error ? cause.message : "Model list failed")
        if (attempt < 3) retry(attempt)
      } finally {
        if (current) setLoading(false)
      }
    }
    function retry(attempt: number) {
      timer = setTimeout(() => void load(false, attempt + 1), 2000 * 2 ** attempt)
    }
    void load(manual.current)
    manual.current = false
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [revision, reconnects, shared])
  function reload() {
    manual.current = true
    refresh()
  }
  return { models, loading, error, paused, reload }
}
