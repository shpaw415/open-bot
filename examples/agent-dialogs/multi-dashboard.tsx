import { ModalContent, Stack, Stat } from "@open-bot/plugin-ui"
import { type ComponentType, type CSSProperties, useState } from "react"

type PluginDashboardProps = {
  plugin: string
  tab: string
  path?: string
  height?: "compact" | "medium" | "tall" | number
  id?: string
  style?: CSSProperties
  className?: string
}

type DialogTheme = {
  mode: "light" | "dark"
  tokens: Record<string, string>
}

type Props = {
  language: "en" | "fr"
  theme?: DialogTheme
  PluginDashboard: ComponentType<PluginDashboardProps>
}

const SERIES = [
  { label: "Q1", revenue: 42, infra: 18 },
  { label: "Q2", revenue: 58, infra: 21 },
  { label: "Q3", revenue: 71, infra: 24 },
  { label: "Q4", revenue: 88, infra: 27 },
]

export default function MultiSourceReport({
  language,
  theme,
  PluginDashboard,
}: Props) {
  const fr = language === "fr"
  const isDark = theme?.mode !== "light"
  const [highlight, setHighlight] = useState<string>("Q4")
  const active =
    SERIES.find((s) => s.label === highlight) ?? SERIES[SERIES.length - 1]!
  const maxVal = 100
  const gridStroke = isDark ? "rgba(255,255,255,0.12)" : "rgba(15,23,42,0.12)"

  return (
    <ModalContent style={{ padding: 0 }}>
      <Stack style={{ gap: 16 }}>
        <div>
          <h3 style={{ margin: "0 0 4px" }}>
            {fr
              ? "Vue combinée multi-sources"
              : "Multi-source executive overview"}
          </h3>
          <p style={{ margin: 0, opacity: 0.78, fontSize: 14 }}>
            {fr
              ? "Combine plusieurs tableaux de bord d’extensions avec un graphique croisé React."
              : "Combines live plugin dashboards with a custom React cross-source comparison chart."}
          </p>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns:
              "repeat(auto-fit, minmax(min(100%, 280px), 1fr))",
            gap: 14,
          }}
        >
          <PluginDashboard
            id="sales-slot"
            plugin="sales-crm"
            tab="pipeline"
            height={300}
          />
          <PluginDashboard
            id="metrics-slot"
            plugin="metrics"
            tab="live"
            height={300}
          />
        </div>

        <div
          style={{
            padding: 16,
            borderRadius: 12,
            border: "1px solid var(--ob-border, #333)",
            background: "var(--ob-surface, transparent)",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 8,
              marginBottom: 12,
            }}
          >
            <strong>
              {fr
                ? "Graphique croisé : Revenus vs Coûts infra"
                : "Cross-source chart: Revenue vs Infra cost"}
            </strong>
            <div
              role="group"
              aria-label={fr ? "Trimestre mis en avant" : "Highlighted quarter"}
              style={{ display: "flex", gap: 6, flexWrap: "wrap" }}
            >
              {SERIES.map((point) => {
                const selected = highlight === point.label
                return (
                  <button
                    key={point.label}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setHighlight(point.label)}
                    style={{
                      padding: "4px 10px",
                      borderRadius: 999,
                      border: "1px solid var(--ob-border, #444)",
                      background: selected
                        ? "var(--ob-primary, #2f5fd0)"
                        : "transparent",
                      color: selected ? "#fff" : "var(--ob-text, inherit)",
                      cursor: "pointer",
                    }}
                  >
                    {point.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div
            style={{
              display: "flex",
              gap: 12,
              flexWrap: "wrap",
              marginBottom: 12,
            }}
          >
            <Stat
              label={fr ? `${active.label} Revenus` : `${active.label} Revenue`}
              value={`$${active.revenue}k`}
            />
            <Stat
              label={fr ? `${active.label} Infra` : `${active.label} Infra`}
              value={`$${active.infra}k`}
            />
            <Stat
              label={fr ? "Marge nette" : "Net margin"}
              value={`${Math.round(((active.revenue - active.infra) / active.revenue) * 100)}%`}
            />
          </div>

          <div
            style={{
              display: "flex",
              gap: 16,
              flexWrap: "wrap",
              fontSize: 12,
              marginBottom: 6,
              color: "var(--ob-muted, inherit)",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span
                aria-hidden="true"
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 2,
                  background: "var(--ob-primary, #2f5fd0)",
                }}
              />
              {fr ? "Revenus" : "Revenue"}
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span
                aria-hidden="true"
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 2,
                  background: "var(--ob-muted, #94a3b8)",
                }}
              />
              {fr ? "Coûts infra" : "Infra cost"}
            </span>
          </div>

          <svg
            viewBox="0 0 440 160"
            role="img"
            aria-label={
              fr
                ? "Comparaison trimestrielle des revenus et coûts infra"
                : "Quarterly revenue vs infrastructure cost comparison"
            }
            style={{ width: "100%", height: 160, display: "block" }}
          >
            {[25, 50, 75, 100].map((v) => {
              const y = 130 - Math.round((v / maxVal) * 110)
              return (
                <line
                  key={v}
                  x1={16}
                  y1={y}
                  x2={424}
                  y2={y}
                  stroke={gridStroke}
                  strokeDasharray="3 3"
                />
              )
            })}
            {SERIES.map((point, idx) => {
              const x = 32 + idx * 100
              const revH = Math.round((point.revenue / maxVal) * 110)
              const infH = Math.round((point.infra / maxVal) * 110)
              const isActive = point.label === highlight
              return (
                <g key={point.label}>
                  <rect
                    x={x}
                    y={130 - revH}
                    width={28}
                    height={revH}
                    rx={4}
                    fill="var(--ob-primary, #2f5fd0)"
                    opacity={isActive ? 1 : 0.55}
                  />
                  <rect
                    x={x + 34}
                    y={130 - infH}
                    width={28}
                    height={infH}
                    rx={4}
                    fill="var(--ob-muted, #94a3b8)"
                    opacity={isActive ? 0.95 : 0.45}
                  />
                  <text
                    x={x + 31}
                    y={150}
                    textAnchor="middle"
                    fontSize={12}
                    fill="currentColor"
                  >
                    {point.label}
                  </text>
                </g>
              )
            })}
          </svg>
        </div>
      </Stack>
    </ModalContent>
  )
}
