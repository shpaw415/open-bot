import { readFileSync } from "node:fs"
import { buildReact, mount } from "./index"

// The desktop compiles a single component into an untrusted document. Use
// the published runtime unchanged and never load the agent's code in Bun.
const entry = `
import {createElement, useEffect, useId, useState} from "react"
import {createRoot} from "react-dom/client"
import {App} from "@open-bot/plugin-ui"
import View from "./View"
const language = document.documentElement.lang === "fr" ? "fr" : "en"
function resolveHeight(height) {
  if (height === "compact") return 240
  if (height === "medium") return 360
  if (height === "tall") return 520
  if (typeof height === "number" && Number.isFinite(height)) {
    return Math.max(180, Math.min(1200, Math.round(height)))
  }
  return 320
}
function PluginDashboard({ plugin, tab, path, height = 320, id, style, className }) {
  const autoId = "slot_" + useId().replace(/[^A-Za-z0-9_-]/g, "")
  const slotId = typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : autoId
  const px = resolveHeight(height)
  return createElement("open-bot-dashboard", {
    "data-slot-id": slotId,
    plugin,
    tab,
    ...(typeof path === "string" && path ? { path } : {}),
    "aria-hidden": "true",
    className,
    style: {
      display: "block",
      width: "100%",
      minHeight: 180,
      height: px,
      boxSizing: "border-box",
      ...style,
    },
  })
}
function Root() {
  const dlg = window.openbot && window.openbot.dialog
  const [theme, setTheme] = useState(() => (dlg && dlg.getTheme ? dlg.getTheme() : undefined))
  useEffect(() => {
    if (!dlg || !dlg.onTheme) return
    return dlg.onTheme((next) => setTheme(next))
  }, [dlg])
  return (
    <App language={language} theme={theme}>
      <View
        dialog={dlg}
        language={language}
        theme={theme}
        PluginDashboard={PluginDashboard}
      />
    </App>
  )
}
createRoot(document.getElementById("root")!).render(<Root />)
`
export function buildDialog(source: string) {
  if (!source.trim() || Buffer.byteLength(source) > 96000)
    throw Error("Expected a TSX component up to 96000 bytes")
  for (const item of new Bun.Transpiler({ loader: "tsx" }).scanImports(
    source,
  )) {
    if (
      ![
        "react",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "@open-bot/plugin-ui",
      ].includes(item.path)
    )
      throw Error(
        "Dialog components can import only React and @open-bot/plugin-ui",
      )
  }
  const html = buildReact(
    [
      { source: "index.html", content: mount, exec: false },
      { source: "main.tsx", content: entry, exec: false },
      { source: "View.tsx", content: source, exec: false },
    ],
    "index.html",
  )
  if (html.length > 320000)
    throw Error("Compiled dialog exceeds 320000 characters")
  return html
}
if (import.meta.main) process.stdout.write(buildDialog(readFileSync(0, "utf8")))
