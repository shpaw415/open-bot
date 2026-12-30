import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  type DashboardLanguage,
  validateDashboardLanguages,
} from "../../../packages/plugin-kit/src/dashboard-languages"
import { api } from "./api"
import { useEventStream } from "./hooks"
import { createTexts } from "./texts"
import { sourceText, translator } from "./translate"

type LanguageOptions = {
  account: string
  options: { id: string; name: string; code: string; pluginId: string }[]
  selection: string
  language: (DashboardLanguage & { pluginId: string }) | null
}
const path = "/api/plugins/language"
const TextContext = createContext(createTexts(sourceText))
const OptionsContext = createContext<{
  catalog: LanguageOptions | null
  save: (selection: string) => Promise<void>
  retry: () => void
  failed: boolean
} | null>(null)

export const useDashboardText = () => useContext(TextContext)
export const useDashboardLanguages = () => useContext(OptionsContext)

// Async callbacks read the latest wording when they report a result. A
// language change must never replay a fetch, wake a desktop or reset a form.
export function useDashboardTextRef() {
  const text = useDashboardText()
  const live = useRef(text)
  useLayoutEffect(() => {
    live.current = text
  }, [text])
  return live
}

export function DashboardTextProvider({
  base,
  pack,
  children,
}: {
  base: string
  pack?: DashboardLanguage | null
  children: ReactNode
}) {
  const text = useMemo(() => createTexts(translator(base, pack)), [base, pack])
  useLayoutEffect(() => {
    document.documentElement.lang = pack?.code ?? (text.tr.fr ? "fr" : "en")
  }, [text, pack])
  return <TextContext.Provider value={text}>{children}</TextContext.Provider>
}

// A login, password change or setup page never loads plugin text. The parent
// keys this boundary by account. A newer read invalidates earlier responses.
export function DashboardLanguageProvider({
  account,
  base,
  children,
}: {
  account: string
  base: string
  children: ReactNode
}) {
  const [catalog, setCatalog] = useState<LanguageOptions | null>(null)
  const [failed, setFailed] = useState(false)
  const { subscribe, reconnects } = useEventStream(true)
  const pending = useRef<AbortController | null>(null)
  const refresh = useCallback(async () => {
    pending.current?.abort()
    const request = new AbortController()
    pending.current = request
    try {
      const data = await api<LanguageOptions>(path, {
        cache: "no-store",
        signal: request.signal,
      })
      if (request.signal.aborted) return
      if (data.account !== account || !Array.isArray(data.options))
        throw Error()
      if (data.language) {
        const { code, name, messages } = data.language
        if (validateDashboardLanguages([{ code, name, messages }]).length)
          throw Error()
      }
      setCatalog(data)
      setFailed(false)
    } catch {
      if (!request.signal.aborted) {
        setCatalog(null)
        setFailed(true)
      }
    }
  }, [account])
  useEffect(() => {
    void refresh()
    const unsubscribe = subscribe((event) => {
      if (
        [
          "plugins.changed",
          "packs.changed",
          "team.changed",
          "dashboard-language.changed",
        ].includes(event.type ?? "")
      )
        void refresh()
    })
    return () => {
      pending.current?.abort()
      pending.current = null
      unsubscribe()
    }
  }, [subscribe, reconnects, refresh])
  const save = useCallback(
    async (selection: string) => {
      try {
        await api(path, { method: "PUT", body: JSON.stringify({ selection }) })
      } finally {
        if (pending.current) await refresh()
      }
    },
    [refresh],
  )
  const value = useMemo(
    () => ({ catalog, failed, retry: refresh, save }),
    [catalog, failed, refresh, save],
  )
  return (
    <OptionsContext.Provider value={value}>
      <DashboardTextProvider
        base={base}
        pack={catalog?.account === account ? catalog.language : null}
      >
        {children}
      </DashboardTextProvider>
    </OptionsContext.Provider>
  )
}
