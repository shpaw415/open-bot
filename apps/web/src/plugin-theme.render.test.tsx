import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { useTheme } from "@shpaw415/mui-lite/theme"
import { act, useContext } from "react"
import { createRoot } from "react-dom/client"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import { resolveTheme } from "../../../packages/plugin-kit/src/theme"
import { FrameTheme, SetShellTheme, SetThemeOverrides } from "./plugin-theme"
import { ThemeModeProvider, useThemeMode } from "./theme"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

test("explicit mode survives OS changes and shell, mui-lite and frames share live colors", async () => {
  const media = window.matchMedia
  const query = Object.assign(new EventTarget(), { matches: false })
  window.matchMedia = ((q) =>
    q === "(prefers-color-scheme: dark)"
      ? (query as unknown as MediaQueryList)
      : media.call(window, q)) as typeof window.matchMedia
  const root = createRoot(document.createElement("div"))
  const previous = localStorage.getItem("ob-theme")
  localStorage.removeItem("ob-theme")
  let controls!: ReturnType<typeof useThemeMode>
  let setTheme!: React.ContextType<typeof SetShellTheme>
  let override!: React.ContextType<typeof SetThemeOverrides>
  let snapshot!: NonNullable<React.ContextType<typeof FrameTheme>>
  let colors!: ReturnType<typeof useTheme>
  function Probe() {
    controls = useThemeMode()
    setTheme = useContext(SetShellTheme)
    override = useContext(SetThemeOverrides)
    const frame = useContext(FrameTheme)
    if (!frame) throw Error("Missing frame theme")
    snapshot = frame
    colors = useTheme()
    return null
  }
  async function system(dark: boolean) {
    await act(async () => {
      query.matches = dark
      query.dispatchEvent(new Event("change"))
    })
  }
  try {
    await act(async () =>
      root.render(
        <ThemeModeProvider>
          <Probe />
        </ThemeModeProvider>,
      ),
    )
    expect(snapshot.mode).toBe("light")
    await system(true)
    expect(snapshot.mode).toBe("dark")
    await act(async () => controls.toggle())
    await system(false)
    await system(true)
    expect(snapshot.mode).toBe("light")
    const forest = stock.dashboard.themes[0]
    if (!forest) throw Error("Missing Forest theme")
    await act(async () => setTheme(forest))
    await act(async () => override({ light: { elevated: "#fafffa" } }))
    expect(snapshot.tokens.elevated).toBe("#fafffa")
    expect(
      document.documentElement.style.getPropertyValue("--ob-elevated"),
    ).toBe("#fafffa")
    expect(colors["text-primary"].light).toBe(snapshot.tokens.accent)
    expect(colors["text-error"].light).toBe(snapshot.tokens.danger)
    await act(async () => override(null))
    expect(snapshot.tokens.elevated).toBe(forest.light.surface)
    await act(async () => setTheme(null))
    expect(snapshot.tokens).toEqual(resolveTheme("light").tokens)
  } finally {
    await act(async () => root.unmount())
    window.matchMedia = media
    if (previous === null) localStorage.removeItem("ob-theme")
    else localStorage.setItem("ob-theme", previous)
  }
})
