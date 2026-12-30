import { useDashboardText } from "../dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import Select from "@shpaw415/mui-lite/Select"
import Skeleton from "@shpaw415/mui-lite/Skeleton"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useRef, useState } from "react"
import { useElementWidth } from "../hooks"
import { hasProviderLogo, ProviderLogo } from "../provider-logos"
import { SubscriptionUsageMeters } from "../SubscriptionUsage"
import Stack from "../stack"
import {
  DEFAULT_ALERT_THRESHOLD,
  formatRelativeAgo,
  planBadgeLabel,
  snapshotTone,
  useNow,
} from "../subscription-usage"
import {
  type ChartTheme,
  fleetOption,
  type KindTotals,
  kindAreaOption,
  kindBarOption,
  tokensFor,
  type UsageDay,
} from "../usage-charts"
import { useChartColors } from "../use-tool-palette"
import type { AdminUser, UsageBody } from "./types"

// An error boundary cannot catch a rejected chart chunk or async init.
function UsageChart({ option, label }: { option: object; label: string }) {
  const { tr } = useDashboardText()
  const ref = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  const signature = JSON.stringify(option)
  useEffect(() => {
    const node = ref.current
    if (!node || failed) return
    let disposed = false
    let chart: import("echarts").ECharts | undefined
    let observer: ResizeObserver | undefined
    void import("echarts")
      .then((ec) => {
        if (disposed) return
        chart = ec.init(node)
        chart.setOption(JSON.parse(signature))
        observer = new ResizeObserver(() => chart?.resize())
        observer.observe(node)
      })
      .catch(() => {
        if (!disposed) setFailed(true)
      })
    return () => {
      disposed = true
      observer?.disconnect()
      chart?.dispose()
    }
  }, [signature, failed])
  return failed ? (
    <div>
      {tr("Chart unavailable. Exact counts are shown below.")}{" "}
      <Button size="small" onClick={() => setFailed(false)}>
        {tr("Retry chart")}
      </Button>
    </div>
  ) : (
    <div role="img" aria-label={label} ref={ref} style={{ height: 240 }} />
  )
}

const count = new Intl.NumberFormat("en-US").format
function totalsByKind(daily: UsageDay[], id: string) {
  const totals = new Map<string, KindTotals>()
  for (const day of daily) {
    const user = day.users.find((row) => row.userId === id)
    if (!user) continue
    for (const [kind, values] of Object.entries(user.byKind)) {
      const sum = totals.get(kind) ?? {
        totalTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        calls: 0,
      }
      sum.totalTokens += values.totalTokens
      sum.promptTokens += values.promptTokens
      sum.completionTokens += values.completionTokens
      sum.calls += values.calls
      totals.set(kind, sum)
    }
  }
  return [...totals].filter(([, sum]) => sum.totalTokens || sum.calls)
}

export function UsageTab({
  users,
  daily,
  loading,
  usage,
  selectedId,
  onSelect,
}: {
  users: AdminUser[]
  daily: UsageDay[]
  loading: boolean
  usage: UsageBody | null
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  const { tr } = useDashboardText()
  const [themeRef, width] = useElementWidth<HTMLDivElement>()
  const [defaultTheme, setTheme] = useState<ChartTheme>({
    text: "#1c1b1f",
    split: "rgba(127,127,127,0.28)",
  })
  const theme = useChartColors(defaultTheme)

  useEffect(() => {
    const el = themeRef.current
    if (!el) return
    const color = getComputedStyle(el).color
    if (color) setTheme({ text: color, split: "rgba(127,127,127,0.28)" })
  }, [themeRef])

  const selectedUser = users.find((row) => row.id === selectedId) ?? null
  const kinds = selectedUser ? totalsByKind(daily, selectedUser.id) : []
  const summary = selectedUser ? tokensFor(daily, selectedUser.id) : null
  const subNow = useNow(
    30_000,
    Boolean(usage?.subscriptionUsage && usage.subscriptionUsage.length > 0),
  )

  return (
    <div
      ref={themeRef}
      style={{
        minWidth: 0,
        overflowWrap: "anywhere",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      {loading ? (
        <output aria-label={tr("Loading usage")}>
          <Skeleton height={260} />
        </output>
      ) : !usage ? (
        <output>{tr("Usage unavailable. Refresh the admin page to retry.")}</output>
      ) : (
        <Stack spacing={1.5}>
          {usage.subscriptionUsage && usage.subscriptionUsage.length > 0 ? (
            <Paper variant="outlined" sx={{ p: 1.5 }}>
              {(() => {
                const threshold =
                  usage.subscriptionThreshold ?? DEFAULT_ALERT_THRESHOLD
                const now = subNow
                return (
                  <>
                    <Typography
                      component="h2"
                      variant="subtitle1"
                      sx={{ mb: 0.5 }}
                    >
                      {tr("Shared team subscription limits")}
                    </Typography>
                    <Typography
                      variant="caption"
                      color="textSecondary"
                      sx={{ display: "block", mb: 1.25 }}
                    >
                      {tr("5-hour and weekly rolling limits for the shared team account. Alerts fire at ≤ ")}{threshold}{tr("% remaining.")}
                    </Typography>
                    <Stack spacing={1.25}>
                      {usage.subscriptionUsage.map((item) => {
                        const tone = snapshotTone(item, threshold, now)
                        const badge = planBadgeLabel(item, false)
                        const ago = formatRelativeAgo(
                          item.observedAt,
                          now,
                          false,
                        )
                        return (
                          <div key={`${item.scope}:${item.provider}`}>
                            <div
                              className="ob-sub-dash-head"
                              style={{ marginBottom: 8 }}
                            >
                              {hasProviderLogo(item.provider) ? (
                                <ProviderLogo id={item.provider} size={18} />
                              ) : null}
                              <strong>{item.label}</strong>
                              <div className="ob-sub-badges">
                                {badge ? (
                                  <span className="ob-sub-badge">{badge}</span>
                                ) : null}
                                {tone === "critical" ? (
                                  <span
                                    className="ob-sub-badge"
                                    data-tone="critical"
                                  >
                                    ≤ {threshold}{tr("% left")}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            {item.error ? (
                              <div
                                className="ob-sub-error-note"
                                role="status"
                                style={{ marginBottom: 8 }}
                              >
                                <span>{item.error}</span>
                              </div>
                            ) : null}
                            <SubscriptionUsageMeters
                              item={item}
                              threshold={threshold}
                              fr={tr.fr}
                              grid
                              now={now}
                            />
                            <div
                              className="ob-sub-meter-meta"
                              style={{ marginTop: 6 }}
                            >
                              <span>
                                {item.stale
                                  ? tr("Cached{0}", ago ? ` · ${ago}` : "")
                                  : tr("Updated {0}", ago || "just now")}
                              </span>
                            </div>
                          </div>
                        )
                      })}
                    </Stack>
                  </>
                )
              })()}
            </Paper>
          ) : null}
          <Paper variant="outlined" sx={{ p: 1.5 }}>
            <Typography component="h2" variant="subtitle1">
              {tr("Proxy tokens by user · ")}{usage.days}{tr(" days (UTC)")}
            </Typography>
            <Typography variant="caption" color="textSecondary">
              {tr("OpenBot LLM proxy only. Provider logins inside a desktop are not included.")}
            </Typography>
            {usage.totals.totalTokens > 0 ? (
              <UsageChart
                label={tr("Daily proxy tokens for all users")}
                option={fleetOption(daily, theme)}
              />
            ) : (
              <p>{tr("No proxy tokens recorded for this period.")}</p>
            )}
            <strong>
              {count(usage.totals.totalTokens)}{tr(" tokens ·")}{" "}
              {count(usage.totals.calls)}{tr(" calls across all users")}
            </strong>
            <details>
              <summary style={{ cursor: "pointer", paddingBlock: 8 }}>
                {tr("Daily counts by user")}
              </summary>
              <div style={{ maxHeight: 280, overflow: "auto" }}>
                <table style={{ width: "100%", textAlign: "right" }}>
                  <thead>
                    <tr>
                      <th>{tr("Day (UTC)")}</th>
                      <th>{tr("User")}</th>
                      <th>{tr("Tokens")}</th>
                      <th>{tr("Calls")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {daily.flatMap(({ day, users }) =>
                      users.map((user) => {
                        const values = Object.values(user.byKind)
                        return (
                          <tr key={`${day}-${user.userId}`}>
                            <td>{day}</td>
                            <td>{user.email}</td>
                            <td>
                              {count(
                                values.reduce((n, k) => n + k.totalTokens, 0),
                              )}
                            </td>
                            <td>
                              {count(values.reduce((n, k) => n + k.calls, 0))}
                            </td>
                          </tr>
                        )
                      }),
                    )}
                  </tbody>
                </table>
              </div>
            </details>
          </Paper>
          <Paper variant="outlined" sx={{ p: 1.5, minWidth: 0 }}>
            <Select
              name="admin-usage-user"
              label={tr("User")}
              value={selectedUser?.id ?? ""}
              sx={{ mt: 1, width: "100%", maxWidth: 360 }}
              onSelect={(value: string) => onSelect(value)}
            >
              {(selectedUser
                ? users
                : [
                    {
                      id: "",
                      email: users.length ? tr("Select a user") : tr("No users"),
                    },
                    ...users,
                  ]
              ).map((row) => (
                <option key={row.id} value={row.id}>
                  {row.email}
                </option>
              ))}
            </Select>
            {selectedUser && summary ? (
              <>
                <Typography component="h2" variant="subtitle1" sx={{ my: 1 }}>
                  {selectedUser.email} · {count(summary.total)}{tr(" tokens ·")}{" "}
                  {count(summary.calls)}{tr(" calls")}
                </Typography>
                {summary.total > 0 && (
                  <Stack
                    direction={width < 820 ? "column" : "row"}
                    spacing={1.5}
                  >
                    <Paper
                      variant="outlined"
                      sx={{ p: 1.5, flex: 1.4, minWidth: 0 }}
                    >
                      <Typography variant="subtitle1">
                        {tr("Daily tokens by kind")}
                      </Typography>
                      <UsageChart
                        label={tr("Daily tokens by kind")}
                        option={kindAreaOption(daily, selectedUser.id, theme)}
                      />
                    </Paper>
                    <Paper
                      variant="outlined"
                      sx={{ p: 1.5, flex: 1, minWidth: 0 }}
                    >
                      <Typography variant="subtitle1">
                        {tr("Prompt vs completion tokens")}
                      </Typography>
                      <UsageChart
                        label={tr("Prompt vs completion tokens by kind")}
                        option={kindBarOption(daily, selectedUser.id, theme)}
                      />
                    </Paper>
                  </Stack>
                )}
                {kinds.length ? (
                  kinds.map(([kind, sum]) => (
                    <Typography key={kind} variant="body2" sx={{ mt: 1 }}>
                      <strong>{kind}</strong> · {count(sum.totalTokens)}{tr(" tokens (")}{count(sum.promptTokens)}{tr(" prompt,")}{" "}
                      {count(sum.completionTokens)}{tr(" completion) ·")}{" "}
                      {count(sum.calls)}{tr(" calls")}
                    </Typography>
                  ))
                ) : (
                  <output>
                    {tr("No proxy activity for this user in this period.")}
                  </output>
                )}
              </>
            ) : (
              <p>
                {users.length
                  ? tr("Select a user to see activity by kind.")
                  : tr("No users available.")}
              </p>
            )}
          </Paper>
        </Stack>
      )}
    </div>
  )
}
