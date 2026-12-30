import type { ContextBudget } from "../../../packages/message-sync/compaction"
import { useEffect, useLayoutEffect, useReducer, useState } from "react"
import { api, ApiHttpError } from "./api"
import type { CronJobInfo } from "./CronView"
import { type EventStream, useDebounced, useSettledTask } from "./hooks"

export type ComposerModel = {
  providerID: string
  modelID: string
  name?: string
  variants?: string[]
  budget?: ContextBudget
}

// Thread selection only gates first paint. Once loaded, the lists belong
// to the running desktop until it sleeps or the account changes.
export function useComposerCatalogs(
  account: string | null,
  messagesLoading: boolean,
  { subscribe, reconnects }: Pick<EventStream, "subscribe" | "reconnects">,
) {
  const [ready, setReady] = useState<string | null>(null)
  const [models, setModels] = useState<ComposerModel[]>([])
  const [modelsError, setModelsError] = useState("")
  const [cronJobs, setCronJobs] = useState<CronJobInfo[]>([])
  const [modelRevision, loadModels] = useReducer(n => n + 1, 0)
  const [cronRevision, loadCron] = useReducer(n => n + 1, 0)
  const scheduleCron = useDebounced(loadCron, 300)
  const enabled = !!account && ready === account

  useLayoutEffect(() => {
    setReady(null)
    setModels([])
    setModelsError("")
    setCronJobs([])
  }, [account])
  useSettledTask(() => setReady(account), !!account && !enabled && !messagesLoading)

  useEffect(() => subscribe(({ type }) => {
    if (type === "models.changed" || type === "config.changed" || type === "team.changed") loadModels()
    if (type === "cron.changed" || type === "team.changed") scheduleCron()
  }), [subscribe, scheduleCron])

  // A provider login can restart OpenCode. Allow a short recovery window,
  // then wait for an explicit reload, a catalog change or a reconnect.
  useEffect(() => {
    if (!enabled) return
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    async function load(attempt: number) {
      try {
        const body = await api<{ models?: ComposerModel[] }>("/api/models?passive=1")
        if (!current) return
        const next = (body.models ?? []).filter(item => item.providerID && item.modelID)
        setModels(next)
        setModelsError(next.length ? "" : "no-accounts")
        if (next.length) return
      } catch (caught) {
        if (!current) return
        if (caught instanceof ApiHttpError && caught.body.error === "desktop_asleep") return
        setModels([])
        setModelsError(caught instanceof Error ? caught.message : "failed to load models")
      }
      if (attempt < 3) timer = setTimeout(() => void load(attempt + 1), 5000 * 2 ** attempt)
    }
    void load(0)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [enabled, modelRevision, reconnects])

  useEffect(() => {
    if (!enabled) return
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    async function load(attempt: number) {
      try {
        const jobs = await api<CronJobInfo[]>("/api/cron")
        if (current) setCronJobs(Array.isArray(jobs) ? jobs : [])
      } catch {
        if (current && attempt < 3) timer = setTimeout(() => void load(attempt + 1), 5000 * 2 ** attempt)
      }
    }
    void load(0)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [enabled, cronRevision, reconnects])

  return { models, modelsError, loadModels, cronJobs, loadCron }
}
