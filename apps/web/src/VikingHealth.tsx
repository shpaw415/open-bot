import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Divider from "@shpaw415/mui-lite/Divider"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useRef, useState } from "react"
import { api } from "./api"
import { ChartView } from "./ChartView"
import { ConfigSection, type ConfigStatus } from "./ConfigSection"
import { Chip } from "./chip"
import { MemoryIcon, RefreshIcon } from "./icons"
import Stack from "./stack"
import type { ChartColors } from "./tool-colors"
import { useChartColors } from "./use-tool-palette"
import {
  cellTone,
  isTotalRow,
  normalizeVikingHealthBody,
  paddedRows,
  queueChartOption,
  searchHeadline,
  type VikingComponentHealth,
  type VikingHealthBody,
  type VikingSemanticProbe,
  type VikingSemanticState,
  vikingdbChartOption,
} from "./viking-health-data"

const STATUS_META: Record<
  VikingHealthBody["status"],
  { label: string; color?: ConfigStatus["color"] }
> = {
  healthy: { label: "Healthy", color: "success" },
  unhealthy: { label: "Unhealthy", color: "error" },
  up: { label: "Running — limited", color: "warning" },
  down: { label: "Unreachable", color: "error" },
  asleep: { label: "Asleep" },
  starting: { label: "Starting", color: "warning" },
}

// How the one-result search probe reads. Its components can all be healthy
// while openviking_find / openviking_search fail: that path ends at the
// embedding provider whose credential OpenViking holds upstream (#273).
const SEMANTIC_META: Record<
  VikingSemanticState,
  { label: string; severity: "success" | "error" | "warning" | "info" }
> = {
  ok: { label: "Working", severity: "success" },
  auth: { label: "Key refused", severity: "error" },
  upstream_credential: { label: "Upstream credential", severity: "error" },
  upstream: { label: "Upstream failure", severity: "error" },
  slow: { label: "Too slow", severity: "error" },
  unsupported: { label: "Not probed", severity: "info" },
  unavailable: { label: "Unreachable", severity: "error" },
  error: { label: "Failing", severity: "error" },
}

const CHIP_COLOR = {
  success: "success",
  error: "error",
  warning: "warning",
  info: "secondary",
} as const

const TONE_COLOR: Record<"success" | "error", string> = {
  success: "#2e7d32",
  error: "#b3261e",
}

function formatTime(at: number) {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}:${String(date.getSeconds()).padStart(2, "0")}`
}

function componentChartOption(
  component: VikingComponentHealth,
  theme: ChartColors,
) {
  if (component.name === "vikingdb")
    return vikingdbChartOption(component, theme)
  if (component.name === "queue") return queueChartOption(component, theme)
  return null
}

function ComponentPanel({ component }: { component: VikingComponentHealth }) {
  const rows = paddedRows(component)
  return (
    <Stack spacing={0.75}>
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography variant="subtitle2" sx={{ flex: 1 }}>
          {component.name}
        </Typography>
        <Chip
          size="small"
          color={
            component.healthy
              ? "success"
              : component.hasErrors
                ? "error"
                : "warning"
          }
        >
          {component.healthy
            ? "Healthy"
            : component.hasErrors
              ? "Errors"
              : "Check"}
        </Chip>
      </Stack>
      {rows.length && component.columns.length > 1 ? (
        <Box sx={{ overflowX: "auto" }}>
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr>
                {component.columns.map((column) => (
                  <th
                    key={column}
                    style={{
                      textAlign: "left",
                      padding: "4px 10px 4px 0",
                      fontWeight: 600,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const total = isTotalRow(row)
                const rowId = row.join("\u{0}")
                return (
                  <tr key={rowId}>
                    {row.map((cell, index) => {
                      const tone = cellTone(cell)
                      const key = `${component.columns[index] ?? "col"}`
                      return (
                        <td
                          key={`${key}:${cell}`}
                          style={{
                            padding: "3px 10px 3px 0",
                            whiteSpace: index === 0 ? "nowrap" : "normal",
                            fontWeight: total ? 600 : 400,
                            color:
                              tone && index > 0 ? TONE_COLOR[tone] : undefined,
                          }}
                        >
                          {cell}
                        </td>
                      )
                    })}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </Box>
      ) : component.status ? (
        // Not a table (free-form detail, "..." placeholder): the full raw
        // text, wrapped and scrollable — never clipped.
        <Box
          sx={{
            maxWidth: "100%",
            maxHeight: 320,
            overflow: "auto",
            bgcolor: "rgba(127,127,127,0.08)",
            borderRadius: 1,
            p: 1,
          }}
        >
          <Typography
            variant="caption"
            sx={{
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              fontFamily: "var(--font-mono, monospace)",
              display: "block",
            }}
          >
            {component.status}
          </Typography>
        </Box>
      ) : (
        <Typography variant="caption" color="textSecondary">
          no detail reported
        </Typography>
      )}
    </Stack>
  )
}

function SemanticPanel({ probe }: { probe: VikingSemanticProbe }) {
  const meta = SEMANTIC_META[probe.state]
  return (
    <Stack spacing={0.5}>
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography variant="subtitle2" sx={{ flex: 1 }}>
          Semantic search
        </Typography>
        <Chip size="small" color={CHIP_COLOR[meta.severity]}>
          {meta.label}
        </Chip>
      </Stack>
      <Typography variant="caption" color="textSecondary">
        One real one-result search — the path openviking_find and
        openviking_search take
        {probe.ms ? ` · ${probe.ms} ms` : ""}
      </Typography>
      {probe.state === "ok" ? (
        <Typography variant="body2" color="textSecondary">
          The search tools can answer.
        </Typography>
      ) : probe.detail ? (
        <Alert severity={meta.severity}>{probe.detail}</Alert>
      ) : null}
    </Stack>
  )
}

// Which upstream credential each kind of call needs — the whole point of
// the card: a 401 from the search tools is the provider's credential, while
// ob-skill get/save never touch that provider and keep working.
function BackendLines({ health }: { health: VikingHealthBody }) {
  if (!health.embeddingProvider && !health.vlmBackend) return null
  return (
    <Stack spacing={0.25}>
      {health.embeddingProvider ? (
        <Typography variant="body2">
          <strong>Embedding:</strong> {health.embeddingProvider}
          {health.embeddingModel ? ` · ${health.embeddingModel}` : ""}
        </Typography>
      ) : null}
      {health.vlmBackend ? (
        <Typography variant="body2">
          <strong>VLM:</strong> {health.vlmBackend} (
          {health.vlmSource === "opencode"
            ? `OpenCode ${health.vlmProvider || "provider"}`
            : health.vlmProvider
              ? `the ${health.vlmProvider} endpoint`
              : "the embedding endpoint"}
          ){health.vlmModel ? ` · ${health.vlmModel}` : ""}
        </Typography>
      ) : null}
      <Typography variant="caption" color="textSecondary">
        find/search need the upstream embedding credential (and the VLM's for
        expanded recall); ob-skill get/save need neither.
      </Typography>
    </Stack>
  )
}

export function VikingHealth() {
  const [health, setHealth] = useState<VikingHealthBody | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const alive = useRef(true)
  const themeRef = useRef<HTMLDivElement>(null)
  const [defaultTheme, setTheme] = useState<{ text: string }>({
    text: "#1c1b1f",
  })
  const theme = useChartColors(defaultTheme)

  const check = useCallback(async () => {
    setLoading(true)
    setHealth(null)
    setError("")
    try {
      // Normalize at the boundary: a partial body (older control plane,
      // dashboard-only deploy) degrades to empty data instead of crashing
      // on `.length` mid-render.
      const body = normalizeVikingHealthBody(
        await api<unknown>("/api/viking/health"),
      )
      if (alive.current) setHealth(body)
    } catch (caught: unknown) {
      if (alive.current) {
        setError(
          caught instanceof Error ? caught.message : "health check failed",
        )
      }
    } finally {
      if (alive.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // Chart text color follows the page theme, exactly like Hardware's chart
  // (probed once at mount — the hidden div's color is theme-driven, not
  // data-driven).
  useEffect(() => {
    const el = themeRef.current
    if (!el) return
    const color = getComputedStyle(el).color
    if (color) setTheme({ text: color })
  }, [])

  // The headline is the search verdict when the search is what fails: a
  // green "Healthy" over a dead upstream credential is the #273 confusion.
  const meta = health
    ? searchHeadline(health.semantic) === "failing"
      ? { label: "Search failing", color: "error" as const }
      : searchHeadline(health.semantic) === "degraded"
        ? { label: "Search slow", color: "warning" as const }
        : STATUS_META[health.status]
    : null
  const healthyCount = health
    ? health.components.filter((component) => component.healthy).length
    : 0
  const charted = health
    ? health.components
        .map((component) => ({
          component,
          option: componentChartOption(component, theme),
        }))
        .filter(
          (
            entry,
          ): entry is {
            component: VikingComponentHealth
            option: object
          } => entry.option !== null,
        )
    : []

  return (
    <ConfigSection
      icon={<MemoryIcon fontSize="small" />}
      title="OpenViking health"
      description="Checks your running OpenViking instance without waking a sleeping desktop. Each check runs a semantic search and may incur an embedding provider charge. An empty collection can pass without testing the provider credential."
      status={
        loading && !health
          ? null
          : meta
            ? { label: meta.label, color: meta.color }
            : null
      }
    >
      {/* Theme probe for chart text color */}
      <div
        ref={themeRef}
        style={{ position: "absolute", visibility: "hidden" }}
      >
        t
      </div>
      <Stack spacing={1.25}>
        {health?.mode === "shared" ? (
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            flexWrap="wrap"
          >
            <Chip size="small" color="secondary">
              {`Shared OpenViking · ${health.deployment ?? "managed"}`}
            </Chip>
            {typeof health.projectsCount === "number" ? (
              <Typography variant="caption" color="textSecondary">
                {`${health.projectsCount} accessible project${health.projectsCount === 1 ? "" : "s"}`}
              </Typography>
            ) : null}
          </Stack>
        ) : null}
        {error ? <Alert severity="error">{error}</Alert> : null}
        {health?.detail ? (
          <Typography variant="body2" color="textSecondary">
            {health.detail}
          </Typography>
        ) : null}
        {health?.semantic ? <SemanticPanel probe={health.semantic} /> : null}
        {health ? <BackendLines health={health} /> : null}
        {health?.errors.length ? (
          <Alert severity="error">
            <Stack spacing={0.5}>
              {health.errors.map((line) => (
                <Typography key={line} variant="body2">
                  {line}
                </Typography>
              ))}
            </Stack>
          </Alert>
        ) : null}
        {health && health.components.length > 1 ? (
          <Typography variant="body2" color="textSecondary">
            {healthyCount}/{health.components.length} components healthy
          </Typography>
        ) : null}
        {charted.length ? (
          <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap" }}>
            {charted.map(({ component, option }) => (
              <Box
                key={component.name}
                data-chart={component.name}
                sx={{ flex: "1 1 300px", minWidth: 260 }}
              >
                <Typography variant="caption" color="textSecondary">
                  {component.name}
                </Typography>
                <ChartView option={option} height={190} />
              </Box>
            ))}
          </Stack>
        ) : null}
        {health?.components.length ? (
          <Stack spacing={2} divider={<Divider />}>
            {health.components.map((component) => (
              <ComponentPanel key={component.name} component={component} />
            ))}
          </Stack>
        ) : null}
        <Stack direction="row" spacing={1} alignItems="center">
          <Button
            variant="outlined"
            disabled={loading}
            data-ob-tour="memory.health"
            onClick={() => void check()}
            startIcon={<RefreshIcon />}
          >
            {loading
              ? "Checking…"
              : error
                ? "Retry"
                : health
                  ? "Check again"
                  : "Check health"}
          </Button>
          {health ? (
            <Typography variant="caption" color="textSecondary">
              checked at {formatTime(health.checkedAt)}
            </Typography>
          ) : null}
        </Stack>
      </Stack>
    </ConfigSection>
  )
}
