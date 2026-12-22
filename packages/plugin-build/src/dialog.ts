import { readFileSync } from "node:fs"
import { buildReact, mount } from "./index"

// The desktop compiles a single component into an untrusted document. Use
// the published runtime unchanged and never load the agent's code in Bun.
const entry = `
import {createRoot} from "react-dom/client"
import {App} from "@open-bot/plugin-ui"
import View from "./View"
const language = document.documentElement.lang === "fr" ? "fr" : "en"
createRoot(document.getElementById("root")!).render(
  <App language={language}>
    <View dialog={window.openbot.dialog} language={language}/>
  </App>
)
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
