// Synthetic routes for scripts/verify-appearance-settings.cjs. Use the same
// provider hierarchy and installed-plugin refresh path as the dashboard.
import { useContext } from "react"
import { createRoot } from "react-dom/client"
import "../src/app.css"
import "../src/settings.css"
import "../src/ui-control/ui-control.css"
import "../src/device-permission.css"
import "../src/desktop/desktop.css"
import { AppearanceProvider } from "../src/AppearanceProvider"
import { AppearanceSettings } from "../src/AppearanceSettings"
import { AppearanceBrand } from "../src/AppearanceStage"
import { dirtyForms } from "../src/dirty-form"
import { FrameTheme } from "../src/plugin-theme"
import { PluginsProvider, usePlugins } from "../src/plugin-ui"
import { ThemeModeProvider } from "../src/theme"
import { VaultOverrideCheckbox } from "../src/vault-lock"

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
        {dialog && (
          <div
            style={{ background: "var(--ob-surface)" }}
            data-protected-test=""
          >
            <div className="ob-settings-grid">
              <section>
                <div>
                  <button type="button" data-ob-ui-protected="true">
                    Account
                  </button>
                </div>
              </section>
            </div>
            <button
              type="button"
              className="ob-search-row"
              data-ob-ui-protected="true"
            >
              Account
            </button>
            <div className="ob-renderer-bar" data-ob-ui-protected="true">
              Share code
            </div>
            <div className="ob-provider-form">
              <div data-ob-ui-protected="true">
                <VaultOverrideCheckbox checked={false} onChange={() => {}} />
              </div>
            </div>
            <div className="ob-thread-questions" data-ob-ui-protected="true">
              <article className="ob-question" data-ob-ui-protected="true">
                Pending request
              </article>
            </div>
            <div className="ob-guard-active" data-ob-ui-protected="true">
              Active guard
            </div>
            <div
              className="ob-device-layer"
              data-ob-ui-protected="true"
              hidden
            />
            <dialog
              className="ob-uc-dialog-shell"
              data-ob-ui-protected="true"
            />
          </div>
        )}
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
Object.assign(window, { show, hasDirty: dirtyForms.hasDirty })
show("/config/appearance")
