import CssBaseline from "@shpaw415/mui-lite/CssBaseline"
import { DefaultTheme, ThemeProvider } from "@shpaw415/mui-lite/theme"
import type { ReactNode } from "react"
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react"
import "@shpaw415/mui-lite/style.css"
import type { ShellTheme } from "../../../packages/plugin-kit/src/shell"
import {
  type ResolvedTheme,
  resolveTheme,
} from "../../../packages/plugin-kit/src/theme"
import {
  applyShellColors,
  FrameTheme,
  SetShellTheme,
  SetThemeOverrides,
  type ShellThemeOverrides,
} from "./plugin-theme"

export type ThemeMode = "light" | "dark"

const STORAGE_KEY = "ob-theme"

function systemTheme(): ThemeMode {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark"
  }
  return "light"
}

function storedTheme(): ThemeMode | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === "light" || stored === "dark") return stored
  } catch {
    // private mode / SSR — fall through to system
  }
  return null
}

type ThemeModeContextValue = {
  mode: ThemeMode
  toggle: () => void
  setMode: (mode: ThemeMode) => void
}

// Additional mui-lite roles outside the public palette.
const muiRoles = {
  // Secondary accent (teal) kept from the previous theme; sits next to the
  // blue primary and the IDE's VSCode-style blues without competing.
  "bg-secondary": {
    light: "#4db6ac",
    dark: "#26a69a",
    main: "#009688",
  },
  "bg-error": {
    light: "#d32f2f",
    dark: "#c4372f",
    main: "#c4372f",
  },
  "bg-success": {
    light: "#2e7d32",
    dark: "#2f7d46",
    main: "#2f7d46",
  },
  "bg-warning": {
    light: "#b26205",
    dark: "#b98036",
    main: "#b98036",
  },
  "text-info": {
    light: "#0277bd",
    dark: "#7cc7ff",
    main: "#0288d1",
  },
} as const

const ThemeModeContext = createContext<ThemeModeContextValue>({
  mode: "light",
  toggle: () => {},
  setMode: () => {},
})

export function useThemeMode(): ThemeModeContextValue {
  return useContext(ThemeModeContext)
}

export function ThemeModeProvider({ children }: { children: ReactNode }) {
  const [choice, setChoice] = useState(storedTheme)
  const [system, setSystem] = useState<ThemeMode>(() =>
    typeof window === "undefined" ? "dark" : systemTheme(),
  )
  const mode = choice ?? system
  const setMode = useCallback((next: ThemeMode) => {
    setChoice(next)
    try {
      localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // Storage unavailable. The explicit choice still wins this session.
    }
  }, [])
  const toggle = useCallback(() => {
    setMode(mode === "dark" ? "light" : "dark")
  }, [mode, setMode])

  useEffect(() => {
    if (choice || typeof window.matchMedia !== "function") return
    const query = window.matchMedia("(prefers-color-scheme: dark)")
    const update = () => setSystem(query.matches ? "dark" : "light")
    query.addEventListener("change", update)
    update()
    return () => query.removeEventListener("change", update)
  }, [choice])

  // Keep <meta name="color-scheme"> and <html> in sync for native controls.
  // The pre-React bootstrap in index.html already set data-theme + background;
  // this keeps them authoritative after hydration.
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = mode
    document.documentElement.style.colorScheme = mode
    let meta = document.querySelector<HTMLMetaElement>(
      'meta[name="color-scheme"]',
    )
    if (!meta) {
      meta = document.createElement("meta")
      meta.name = "color-scheme"
      document.head.appendChild(meta)
    }
    meta.content = mode
  }, [mode])

  const [selected, setSelected] = useState<ShellTheme | null>(null)
  const [overrides, setOverrides] = useState<ShellThemeOverrides | null>(null)
  const customColors = !!(selected || overrides)
  useLayoutEffect(() => {
    const root = document.documentElement
    root.toggleAttribute("data-ob-custom-colors", customColors)
    return () => root.removeAttribute("data-ob-custom-colors")
  }, [customColors])
  const palettes = useMemo(
    () => ({
      light: resolveTheme("light", selected?.light, overrides?.light).tokens,
      dark: resolveTheme("dark", selected?.dark, overrides?.dark).tokens,
    }),
    [selected, overrides],
  )
  const frameTheme = useMemo(
    () => ({ mode, tokens: palettes[mode] }),
    [mode, palettes],
  )
  useLayoutEffect(
    () => applyShellColors(document.documentElement.style, frameTheme.tokens),
    [frameTheme],
  )
  const theme = useMemo(() => {
    const token = (key: keyof ResolvedTheme) => ({
      light: palettes.light[key],
      dark: palettes.dark[key],
      main: palettes[mode][key],
    })
    return {
      ...DefaultTheme,
      ...muiRoles,
      "bg-main": token("background"),
      "bg-surface": token("surface"),
      "bg-primary": token("primary"),
      "text-main": token("text"),
      "text-secondary": token("secondary"),
      "text-primary": token("accent"),
      "text-success": token("success"),
      "text-warning": token("warning"),
      "text-error": token("danger"),
      theme: mode,
    } as typeof DefaultTheme
  }, [mode, palettes])
  const value = useMemo(
    () => ({ mode, toggle, setMode }),
    [mode, toggle, setMode],
  )

  return (
    <ThemeModeContext.Provider value={value}>
      <ThemeProvider
        theme={theme}
        WrapperElement="div"
        sx={{
          height: "100dvh",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <CssBaseline />
        <SetShellTheme.Provider value={setSelected}>
          <SetThemeOverrides.Provider value={setOverrides}>
            <FrameTheme.Provider value={frameTheme}>
              {children}
            </FrameTheme.Provider>
          </SetThemeOverrides.Provider>
        </SetShellTheme.Provider>
      </ThemeProvider>
    </ThemeModeContext.Provider>
  )
}
