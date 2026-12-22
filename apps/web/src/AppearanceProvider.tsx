import {
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
} from "react"
import { resolveTheme } from "../../../packages/plugin-kit/src/theme"
import { AppearanceStage } from "./AppearanceStage"
import { appearanceCatalog, appearanceSuspended } from "./appearance"
import { AppearanceContext } from "./appearance-context"
import { FrameTheme, SetShellTheme, SetThemeOverrides } from "./plugin-theme"
import { usePlugins } from "./plugin-ui"
import "./appearance-protected.css"

export function AppearanceProvider({
  primary,
  secondary,
  children,
}: {
  primary: string
  secondary: string | null
  children: ReactNode
}) {
  const { plugins, theme, appearance } = usePlugins()
  const setPalette = useContext(SetShellTheme)
  const setColors = useContext(SetThemeOverrides)
  const [safe] = useState(
    () =>
      typeof location !== "undefined" &&
      new URLSearchParams(location.search).get("safe-ui") === "1",
  )
  const [forced, setForced] = useState(false)
  useLayoutEffect(() => {
    const query = window.matchMedia?.("(forced-colors: active)")
    if (!query) return
    const update = () => setForced(query.matches)
    update()
    query.addEventListener?.("change", update)
    return () => query.removeEventListener?.("change", update)
  }, [])
  const suspend = safe || forced || appearanceSuspended(primary, secondary)
  const chosen = useMemo(
    () =>
      appearanceCatalog(plugins).resolve({
        ...appearance?.selection,
        theme: theme?.name,
      }),
    [plugins, appearance, theme?.name],
  )
  const active = useMemo(
    () =>
      suspend
        ? { audioEnabled: false }
        : { ...chosen.styles, audioEnabled: appearance?.audioEnabled === true },
    [suspend, chosen, appearance],
  )
  useLayoutEffect(() => {
    setPalette(suspend ? null : (chosen.theme ?? null))
    setColors(active.tokens?.colors ?? null)
    return () => {
      setPalette(null)
      setColors(null)
    }
  }, [suspend, chosen, active, setPalette, setColors])
  // A protected route in another pane must not reveal its presence to an
  // already running app, or change a drawing just because a dialog opened.
  const mode = useContext(FrameTheme)?.mode ?? "dark"
  const frame = useMemo(
    () => ({
      mode,
      tokens: resolveTheme(
        mode,
        safe || forced ? null : chosen.theme?.[mode],
        safe || forced ? undefined : chosen.styles.tokens?.colors?.[mode],
      ).tokens,
    }),
    [mode, chosen, safe, forced],
  )
  return (
    <AppearanceContext.Provider value={active}>
      <FrameTheme.Provider value={frame}>
        <AppearanceStage />
        {children}
      </FrameTheme.Provider>
    </AppearanceContext.Provider>
  )
}
