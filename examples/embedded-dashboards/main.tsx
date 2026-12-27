import { PluginProvider, useBridge, useLanguage, useModal } from "@open-bot/plugin-react"
import { App, Button, Page, Stack, Stat } from "@open-bot/plugin-ui"
import { createElement, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"

type QuarterPoint = { label: string; primary: number; secondary: number }
type Summary = { rpm: string; errorRate: string; quarters: QuarterPoint[] }
type DashboardSlotProps = {
  plugin: string
  tab: string
  path?: string
  height?: "compact" | "medium" | "tall" | number
  id?: string
}

function DashboardSlot(props: DashboardSlotProps) {
  const { height, ...rest } = props
  return createElement("open-bot-dashboard", {
    ...rest,
    ...(height !== undefined ? { height: String(height) } : {}),
  })
}

function CompareModal({ summary, fr }: { summary: Summary | null; fr: boolean }) {
  const [selected, setSelected] = useState("Q4")
  const points = summary?.quarters ?? []
  const active = points.find((p) => p.label === selected) ?? points[points.length - 1]
  return (
    <App>
      <Page title={fr ? "Vue combinée" : "Combined Overview"}>
        <Stack style={{ gap: 14 }}>
          <p style={{ margin: 0, opacity: 0.8 }}>
            {fr
              ? "Combine un tableau de bord local (montage passif) et une autre extension (consentement requis) avec un graphique React."
              : "Combines a same-plugin dashboard (passive mount) and a cross-plugin slot (host consent required) with a React comparison chart."}
          </p>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))",
              gap: 14,
            }}
          >
            <DashboardSlot
              id="own-kpi"
              plugin="embedded-dashboards"
              tab="summary"
              height="compact"
            />
            <DashboardSlot
              id="peer-stock"
              plugin="stock-dashboard"
              tab="stock"
              height="medium"
            />
          </div>

          {active && (
            <div
              style={{
                padding: 14,
                borderRadius: 10,
                border: "1px solid var(--ob-border, #333)",
                background: "var(--ob-surface, transparent)",
              }}
            >
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
                {points.map((pt) => (
                  <Button
                    key={pt.label}
                    onClick={() => setSelected(pt.label)}
                  >
                    {pt.label}
                  </Button>
                ))}
              </div>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                <Stat label={`${active.label} Primary`} value={String(active.primary)} />
                <Stat label={`${active.label} Secondary`} value={String(active.secondary)} />
              </div>
            </div>
          )}
        </Stack>
      </Page>
    </App>
  )
}

function EmbeddedDashboardApp() {
  const host = useBridge()
  const fr = useLanguage() === "fr"
  const quickSummaryModal = useModal("quick-summary")
  const compareModal = useModal("compare")
  const [summary, setSummary] = useState<Summary | null>(null)
  const [notice, setNotice] = useState("")

  const surface = host?.context.surface
  const embedSlot = host?.context.embedSlot
  const isCompact = surface === "embed" || surface === "modal"
  const isCompareRoute = location.pathname.endsWith("/compare")

  useEffect(() => {
    let alive = true
    void fetch("api/summary")
      .then((res) => (res.ok ? (res.json() as Promise<Summary>) : null))
      .then((data) => {
        if (alive && data) setSummary(data)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  if (isCompareRoute) {
    return <CompareModal summary={summary} fr={fr} />
  }

  return (
    <App>
      <Page title={fr ? "Aperçu des métriques" : "Metrics Overview"}>
        <Stack style={{ gap: isCompact ? 10 : 16 }}>
          <p style={{ margin: 0, opacity: 0.78 }}>
            {surface === "embed"
              ? `Embedded surface (${embedSlot ?? "embed"})`
              : surface === "modal"
                ? "Modal surface"
                : "Full dashboard tab"}
          </p>

          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <Stat label="Requests / min" value={summary?.rpm ?? "—"} />
            <Stat label="Error rate" value={summary?.errorRate ?? "—"} />
          </div>

          {!isCompact && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {host?.supports("apps.open.modal") && (
                <Button
                  onClick={async () => {
                    try {
                      await host.apps.open({
                        tab: "overview",
                        target: "modal",
                        modalSize: "large",
                      })
                    } catch {
                      setNotice(
                        fr
                          ? "Ouverture modale refusée ou limitée."
                          : "Modal open was declined or rate-limited.",
                      )
                    }
                  }}
                >
                  {fr ? "Ouvrir en modale" : "Open in Universal Modal"}
                </Button>
              )}

              {quickSummaryModal && (
                <Button onClick={() => void quickSummaryModal.open()}>
                  {fr ? "Modale d’onglet KPI" : "Open Tab-Backed Modal"}
                </Button>
              )}

              {compareModal && (
                <Button onClick={() => void compareModal.open()}>
                  {fr ? "Modale multi-tableaux" : "Open Composable Modal"}
                </Button>
              )}
            </div>
          )}

          {notice && <output aria-live="polite">{notice}</output>}
        </Stack>
      </Page>
    </App>
  )
}

createRoot(document.getElementById("root")!).render(
  <PluginProvider>
    <EmbeddedDashboardApp />
  </PluginProvider>,
)
