// Synthetic routes for scripts/verify-appearance-settings.cjs. Use the same
// provider hierarchy and installed-plugin refresh path as the dashboard.
import { useContext } from "react"
import { createRoot } from "react-dom/client"
import "../src/app.css"
import "../src/desktop/desktop.css"
import { AppearanceProvider } from "../src/AppearanceProvider"
import { AppearanceSettings } from "../src/AppearanceSettings"
import { AppearanceBrand } from "../src/AppearanceStage"
import { FrameTheme } from "../src/plugin-theme"
import { PluginsProvider, usePlugins } from "../src/plugin-ui"
import { ThemeModeProvider } from "../src/theme"

function Workspace({ dialog }: { dialog: boolean }) {
  const frame = useContext(FrameTheme)
  const { appearance } = usePlugins()
  return (
    <>
      <div
        data-workspace=""
        data-version={appearance?.version}
        data-frame={frame?.tokens.background}
      >
        <nav className="ob-side-nav">
          <button type="button" className="ob-nav-item">
            <AppearanceBrand />
          </button>
        </nav>
        <input aria-label="Draft" />
      </div>
      {dialog && (
        <div role="dialog" aria-label="Approval">
          <button type="button" className="ob-nav-item">
            Approve
          </button>
        </div>
      )}
    </>
  )
}

const root = createRoot(document.body)
function show(
  primary: string,
  secondary: string | null = null,
  dialog = false,
  fr = false,
) {
  root.render(
    <ThemeModeProvider>
      <PluginsProvider active identity="fixture">
        <AppearanceProvider primary={primary} secondary={secondary}>
          <main
            data-route={primary}
            data-split={secondary ?? ""}
            style={{ overflow: "auto", padding: 16 }}
          >
            <Workspace dialog={dialog} />
            {primary === "/config/appearance" && <AppearanceSettings fr={fr} />}
          </main>
        </AppearanceProvider>
      </PluginsProvider>
    </ThemeModeProvider>,
  )
}
Object.assign(window, { show })
show("/config/appearance")
