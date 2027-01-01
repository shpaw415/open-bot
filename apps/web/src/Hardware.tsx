import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Paper from "@shpaw415/mui-lite/Paper"
import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useRef, useState } from "react"
import { api } from "./api"
import { ChartView } from "./ChartView"
import { MemoryIcon, RefreshIcon } from "./icons"
import Stack from "./stack"
import type { ChartColors } from "./tool-colors"
import { useChartColors } from "./use-tool-palette"

type DesktopSample = {
  at: number
  diskUsed: number
  diskFull?: boolean
  diskTotal: number
  memUsed: number
  memMax: number
  cpuPercent: number
  cpuMaxPercent: number
}

type HardwareStats = {
  phase: "starting" | "running" | "sleeping"
  cached?: boolean
  sample: DesktopSample | null
  diskPolicy?: "monitor" | "warn" | "block"
  diskMaxBytes: number | null
  history: DesktopSample[]
}

const POLL_MS = 10_000

function formatBytes(value: number, fr: boolean) {
  const scale = value >= 1024 ** 3 ? 3 : value >= 1024 ** 2 ? 2 : 1
  const units = fr ? ["Ko", "Mo", "Go"] : ["KB", "MB", "GB"]
  const amount = Math.max(0, value / 1024 ** scale)
  const digits = scale === 1 ? 0 : 1
  return amount.toLocaleString(fr ? "fr-CA" : "en-CA", { minimumFractionDigits: digits, maximumFractionDigits: digits }) + " " + units[scale - 1]
}

function formatClock(at: number) {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}`
}

function meterColor(percent: number) {
  if (percent >= 90) return "#b3261e"
  if (percent >= 80) return "#9a6c00"
  return "#6750a4"
}

function Meter({
  label,
  percent,
  caption,
}: {
  label: string
  percent: number
  caption: string
}) {
  const clamped = Math.max(0, Math.min(100, percent))
  const color = meterColor(clamped)
  return (
    <Paper variant="outlined" sx={{ p: 1.5, flex: 1, minWidth: 200 }}>
      <Stack direction="row" spacing={1} alignItems="baseline">
        <Typography variant="subtitle2" sx={{ flex: 1 }}>
          {label}
        </Typography>
        <Typography variant="subtitle1">{percent.toFixed(0)}%</Typography>
      </Stack>
      <Box
        sx={{
          mt: 1,
          height: 8,
          borderRadius: 4,
          bgcolor: "rgba(127,127,127,0.28)",
          overflow: "hidden",
        }}
      >
        <Box
          sx={{
            height: "100%",
            width: `${clamped}%`,
            borderRadius: 4,
            bgcolor: color,
            transition: "width 0.4s ease, bgcolor 0.4s ease",
          }}
        />
      </Box>
      <Typography variant="caption" color="textSecondary">
        {caption}
      </Typography>
    </Paper>
  )
}

function historyOption(
  history: DesktopSample[],
  theme: ChartColors,
  fr: boolean,
  reference?: number | null,
) {
  const labels = history.map((sample) => formatClock(sample.at))
  const axis = {
    axisLabel: { color: theme.text },
    axisLine: { lineStyle: { color: theme.split ?? "rgba(127,127,127,0.28)" } },
    splitLine: {
      lineStyle: { color: theme.split ?? "rgba(127,127,127,0.28)" },
    },
  }
  const series = (name: string, pick: (sample: DesktopSample) => number) => ({
    name,
    type: "line",
    smooth: true,
    showSymbol: false,
    areaStyle: { opacity: 0.15 },
    data: history.map(pick),
  })
  return {
    color: theme.palette ?? ["#6750a4", "#006a6a", "#8b5000"],
    backgroundColor: theme.background,
    textStyle: { color: theme.text, fontSize: 12 },
    tooltip: { trigger: "axis" },
    legend: { textStyle: { color: theme.text }, top: 0 },
    grid: { left: 40, right: 12, top: 36, bottom: 28 },
    xAxis: { type: "category", data: labels, ...axis },
    yAxis: { type: "value", max: 100, ...axis },
    series: [
      series(fr ? "Disque %" : "Disk %", (sample) => {
        const max = reference || sample.diskTotal || 1
        return Math.min(100, (sample.diskUsed / max) * 100)
      }),
      series("RAM %", (sample) => {
        const max = sample.memMax || 1
        return Math.min(100, (sample.memUsed / max) * 100)
      }),
      series("CPU %", (sample) => {
        const max = sample.cpuMaxPercent || 100
        return Math.min(100, (sample.cpuPercent / max) * 100)
      }),
    ],
  }
}

export function Hardware() {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const [stats, setStats] = useState<HardwareStats | null>(null)
  const [error, setError] = useState("")
  const themeRef = useRef<HTMLDivElement>(null)
  const [defaultTheme, setTheme] = useState<{ text: string }>({
    text: "#1c1b1f",
  })
  const theme = useChartColors(defaultTheme)
  const fr = tr.base === "fr"

  const refreshing = useRef(false)
  const load = useCallback((passive = false) => {
    if (refreshing.current) return
    refreshing.current = true
    api<HardwareStats>(passive ? "/api/hardware?passive=1" : "/api/hardware")
      .then((body) => {
        setStats(body)
        setError("")
      })
      .catch((caught) =>
        setError(caught instanceof Error ? caught.message : liveText.current.tr("load failed")),
      )
      .finally(() => {
        refreshing.current = false
      })
  }, [liveText])

  useEffect(() => {
    load()
    const timer = setInterval(() => load(true), POLL_MS)
    return () => clearInterval(timer)
  }, [load])

  useEffect(() => {
    const el = themeRef.current
    if (!el) return
    const color = getComputedStyle(el).color
    if (color) setTheme({ text: color })
  }, [])

  const sample = stats?.sample ?? null
  const hard = stats?.diskPolicy === "block" && !!stats.diskMaxBytes
  const reference = hard ? null : stats?.diskMaxBytes
  const diskMax = reference ?? sample?.diskTotal ?? 0
  const diskPercent =
    sample && diskMax > 0 ? (sample.diskUsed / diskMax) * 100 : 0
  const memPercent =
    sample && sample.memMax > 0 ? (sample.memUsed / sample.memMax) * 100 : 0
  const cpuPercent =
    sample && sample.cpuMaxPercent > 0
      ? (sample.cpuPercent / sample.cpuMaxPercent) * 100
      : 0
  const cpus = sample ? sample.cpuMaxPercent / 100 : 0
  const updated = sample?.at ?? stats?.history.at(-1)?.at ?? 0

  return (
    <Stack spacing={1.5} sx={{ p: 1.5, overflowY: "auto", minHeight: 0 }}>
      <div ref={themeRef}>
        <Stack direction="row" spacing={1} alignItems="center">
          <MemoryIcon />
          <Typography variant="subtitle1" sx={{ flex: 1 }}>
            {tr("Hardware")}
          </Typography>
          <IconButton size="small" onClick={() => load()} aria-label={tr("refresh")}>
            <RefreshIcon />
          </IconButton>
        </Stack>
      </div>
      <Typography variant="caption" color="textSecondary">
        {hard
          ? tr(
              "Private disk includes your home, local tools and personal memory. Team storage is separate. The filesystem reserves some space.",
            )
          : tr(
              "Estimated desktop usage includes the writable layer, home and local tools. Team projects are excluded. Samples refresh every 30 seconds.",
            )}
        {stats?.diskPolicy === "warn" && stats.diskMaxBytes
          ? tr(" Alerts at 85% and 100%.")
          : ""}
        {updated > 0 ? tr(" Last sample {0}.", formatClock(updated)) : ""}
      </Typography>
      {hard && !stats?.sample && (
        <Alert severity="info">
          {tr(
            "Block is configured. Usable disk capacity is verified when the desktop starts.",
          )}
        </Alert>
      )}
      {hard && sample?.diskFull && (
        <Alert severity="warning">
          {tr("Disk full. Delete unneeded files or ask an admin for space.")}
        </Alert>
      )}
      {error ? (
        <Alert severity="error">
          {stats ? tr("Showing previous readings. ") : ""}
          {error}
        </Alert>
      ) : null}
      {stats && sample && (stats.cached || stats.phase !== "running") && (
        <Alert severity="info">
          {stats.phase === "sleeping"
            ? tr("Desktop asleep.")
            : stats.phase === "starting"
              ? tr("Desktop starting.")
              : tr("Live sample unavailable.")}{" "}
          {tr("Showing the last recorded values.")}
        </Alert>
      )}
      {error && !stats ? null : stats === null ? (
        <Box sx={{ p: 2, display: "flex", justifyContent: "center" }}>
          <CircularProgress size={1.5} />
        </Box>
      ) : sample === null ? (
        <Typography variant="body2" color="textSecondary" sx={{ p: 2 }}>
          {stats.phase === "starting"
            ? tr("The desktop is starting — numbers appear in a few seconds.")
            : stats.phase === "sleeping"
              ? tr("The desktop is asleep. No hardware numbers yet.")
              : tr("The desktop is running. No sample available yet — retrying automatically.")}
        </Typography>
      ) : (
        <>
          <Stack
            direction="row"
            spacing={1}
            sx={{ flexWrap: "wrap", rowGap: 1 }}
          >
            <Meter
              label={tr("Disk")}
              percent={diskPercent}
              caption={
                hard && stats.diskMaxBytes
                  ? tr(
                      "{0} used of {1} usable · {2} hard limit",
                      formatBytes(sample.diskUsed, fr),
                      formatBytes(diskMax, fr),
                      formatBytes(stats.diskMaxBytes, fr),
                    )
                  : diskMax > 0
                    ? tr(
                        "{0} used · {1} {2} (not an enforced quota)",
                        formatBytes(sample.diskUsed, fr),
                        formatBytes(diskMax, fr),
                        stats.diskMaxBytes
                          ? fr
                            ? "référence configurée"
                            : "configured reference"
                          : fr
                            ? "taille du système de fichiers hôte"
                            : "host filesystem size",
                      )
                    : tr(
                        "{0} used by this desktop",
                        formatBytes(sample.diskUsed, fr),
                      )
              }
            />
            <Meter
              label="RAM"
              percent={memPercent}
              caption={tr("{0} of {1}", formatBytes(sample.memUsed, fr), formatBytes(sample.memMax, fr))}
            />
            <Meter
              label={tr("Processor")}
              percent={cpuPercent}
              caption={tr("{0} cores of {1}", (sample.cpuPercent / 100).toFixed(2), cpus)}
            />
          </Stack>
          <Paper variant="outlined" sx={{ p: 1.5 }}>
            <Typography variant="subtitle2">{tr("Last 30 minutes")}</Typography>
            {stats.history.length < 2 ? (
              <Typography variant="caption" color="textSecondary">
                {tr("Collecting history — the chart fills in as samples arrive.")}
              </Typography>
            ) : (
              <ChartView
                option={historyOption(stats.history, theme, fr, reference)}
                height={240}
              />
            )}
          </Paper>
        </>
      )}
    </Stack>
  )
}
