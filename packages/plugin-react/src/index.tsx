import type {
  FabPatch,
  OpenBot,
  OpenBotContext,
  OpenBotTheme,
  WindowState,
} from "@open-bot/plugin-kit/sdk"
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react"

type State = {
  host?: OpenBot
  status: "pending" | "ready" | "unavailable" | "failed"
  language: "en" | "fr"
  window: WindowState | null
  thread: OpenBotContext["thread"]
  theme?: Pick<OpenBotTheme, "mode" | "tokens">
}
const defaults: State = {
  status: "unavailable",
  language: "en",
  window: null,
  thread: null,
}
const Frame = createContext(defaults)
const locale = (value: string | null) => (value?.startsWith("fr") ? "fr" : "en")

export function PluginProvider({
  children,
  bridge = globalThis.window?.openbot,
}: {
  children: ReactNode
  bridge?: OpenBot
}) {
  const [state, set] = useState<State>(defaults)
  useEffect(() => {
    const language = locale(
      new URLSearchParams(globalThis.location?.search).get("lang"),
    )
    if (!bridge) {
      set({ ...defaults, language })
      return
    }
    let live = true
    const patch = (next: Partial<State>) => {
      if (live) set((prev) => ({ ...prev, ...next }))
    }
    set({
      ...defaults,
      language,
      status: "pending",
      host: bridge,
      window: bridge.window?.state ?? null,
      thread: bridge.context?.thread ?? null,
    })
    const theme = (value: OpenBotTheme) =>
      patch({ theme: { mode: value.mode, tokens: { ...value.tokens } } })
    if (bridge.theme) theme(bridge.theme)
    const dispose = [
      bridge.window?.onChange((window) => patch({ window })),
      bridge.onContext?.((value) => patch({ thread: value.thread })),
      bridge.theme?.onChange(theme),
    ]
    void bridge.system.info().then(
      (info) => patch({ status: "ready", language: locale(info.language) }),
      () => patch({ status: "failed" }),
    )
    return () => {
      live = false
      for (const stop of dispose) stop?.()
    }
  }, [bridge])
  return (
    <Frame.Provider
      value={state.host === bridge ? state : { ...defaults, status: "pending" }}
    >
      {children}
    </Frame.Provider>
  )
}

export function useCapabilities() {
  const { host, status } = useContext(Frame)
  return {
    status,
    supports: (action: string) =>
      status === "ready" && !!host?.supports(action),
  }
}
export const useLanguage = () => useContext(Frame).language
export const useTheme = () => useContext(Frame).theme
export const useThread = () => useContext(Frame).thread
export const useWindowState = () => useContext(Frame).window
export function useBridge() {
  const { host, status } = useContext(Frame)
  return status === "ready" ? host : undefined
}
export function useFab(id: string) {
  const ob = useBridge()
  if (!ob?.fab || !ob.supports("fab.update")) return undefined
  const fab = ob.fab
  return {
    update: (patch: FabPatch) => fab.update(id, patch),
    show: () => fab.update(id, { visible: true }),
    hide: () => fab.update(id, { visible: false }),
    reset: () => fab.update(id, { reset: true }),
  }
}
export function useModal(id: string) {
  const ob = useBridge()
  if (!ob?.modal || !ob.supports("modal.open")) return undefined
  const modal = ob.modal
  return { open: (data?: unknown) => modal.open({ id, data }) }
}
export function useFloating() {
  const ob = useBridge()
  return ob?.supports("floating.expand") ? ob.floating : undefined
}
export { type Table, useDatabase } from "./database"
export { actionFailure, useDraft } from "./draft"
