import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import { type ReactNode, useEffect, useState } from "react"
import "./admin-help.css"
import { PeopleTab } from "./admin/PeopleTab"
import { Scaling } from "./admin/Scaling"
import { TeamTab } from "./admin/TeamTab"
import type { AdminUser, DayWindow, Invite, UsageBody } from "./admin/types"
import { Updates } from "./admin/Updates"
import { UsageTab } from "./admin/UsageTab"
import { api } from "./api"
import { searchParam, usePaneNav } from "./back-nav"
import { Chip } from "./chip"
import { Improvements } from "./Improvements"
import {
  BarChartIcon,
  ChecklistIcon,
  CloudIcon,
  ContentCopyIcon,
  DownloadIcon,
  PersonIcon,
  WorkIcon,
} from "./icons"
import { PARAM_ADMIN_TAB } from "./routes"
import Stack from "./stack"
import { TeamPacks } from "./TeamPacks"
import { formatTokenCount } from "./team"

type AdminTab =
  | "people"
  | "usage"
  | "improvements"
  | "team"
  | "updates"
  | "scaling"

const ADMIN_TABS: { value: AdminTab; label: string; icon: ReactNode }[] = [
  { value: "people", label: "People", icon: <PersonIcon /> },
  { value: "usage", label: "Usage", icon: <BarChartIcon /> },
  { value: "improvements", label: "Improvements", icon: <ChecklistIcon /> },
  { value: "team", label: "Team", icon: <WorkIcon /> },
  { value: "updates", label: "Updates", icon: <DownloadIcon /> },
  { value: "scaling", label: "Scaling", icon: <CloudIcon /> },
]

function adminTabOf(value: string): AdminTab | null {
  return ADMIN_TABS.some((entry) => entry.value === value)
    ? (value as AdminTab)
    : null
}

export function Admin({
  meId,
  scalingPilot,
}: {
  meId: string
  scalingPilot?: boolean
}) {
  const { tr } = useDashboardText()
  // The active admin section rides ?tab= like every other app screen:
  // Back/Forward and reload restore it; "people" stays the bare default.
  const paneNav = usePaneNav()
  const { pushSearch } = paneNav
  const locationSearch = paneNav.search
  const tabParam = adminTabOf(searchParam(locationSearch, PARAM_ADMIN_TAB))
  const tab =
    tabParam === "scaling" && !scalingPilot ? "people" : (tabParam ?? "people")
  useEffect(() => {
    if (tab === "team") setTeamMounted(true)
  }, [tab])
  const [teamMounted, setTeamMounted] = useState(() => tab === "team")
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [invite, setInvite] = useState("")
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [copy, setCopy] = useState("")
  const [operation, setOperation] = useState<{
    id: string
    label: string
  } | null>(null)
  const [days, setDays] = useState<DayWindow>(30)
  const dataTab = tab === "people" || tab === "usage"
  const accounts = useAdminRead<{ users: AdminUser[] }>(
    dataTab ? "/api/admin/users" : null,
    refresh,
  )
  const codes = useAdminRead<{ invites: Invite[] }>(
    tab === "people" ? "/api/admin/invites" : null,
    refresh,
  )
  const stats = useAdminRead<UsageBody>(
    dataTab ? `/api/admin/usage?days=${days}` : null,
    refresh,
  )
  const users = accounts.data?.users ?? []
  const invites = codes.data?.invites ?? []
  const usage = stats.data
  const loading = accounts.loading || (tab === "people" && codes.loading)
  const [selected, setSelected] = useState<string | null>(null)

  const selectedId =
    users.find((u) => u.id === selected)?.id ?? users[0]?.id ?? null
  function reload() {
    setRefresh((n) => n + 1)
  }
  useEffect(() => {
    if (!operation) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function check(id: string, label: string) {
      try {
        const result = await api<{ state: string; error?: string }>(
          `/api/reset-ops/${encodeURIComponent(id)}`,
        )
        if (!active) return
        if (result.state === "running") {
          timer = setTimeout(() => void check(id, label), 2000)
          return
        }
        if (result.state === "done") setNotice(tr("{0} completed.", label))
        else setError(`${label}: ${result.error || tr("outcome unknown")}`)
        setRefresh((n) => n + 1)
      } catch {
        if (active)
          setError(
            tr("{0}: completion could not be verified. Check the instance before retrying.", label),
          )
      }
      if (active) setOperation(null)
    }
    void check(operation.id, operation.label)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [operation])

  function selectTab(next: AdminTab) {
    pushSearch({
      [PARAM_ADMIN_TAB]: next === "people" ? null : next,
    })
  }

  async function createInvite() {
    setError("")
    setBusy(true)
    try {
      const body = await api<{ code: string }>("/api/admin/invites", {
        method: "POST",
      })
      setInvite(body.code)
      setCopy("")
      reload()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("invite failed"))
    } finally {
      setBusy(false)
    }
  }

  async function act(path: string, init?: RequestInit) {
    setError("")
    setBusy(true)
    try {
      await api(path, init)
      if (path === `/api/admin/users/${meId}/reset-password`) {
        window.location.assign("/")
        return
      }
      if (
        path === `/api/admin/users/${meId}` &&
        init?.body === JSON.stringify({ role: "user" })
      ) {
        window.location.assign("/")
        return
      }
      if (path.startsWith("/api/admin/invites/")) setInvite("")
      setNotice(tr("Changes saved."))
      reload()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("failed"))
    } finally {
      setBusy(false)
    }
  }

  async function resetDesktop(user: AdminUser, backup: boolean) {
    setError("")
    setBusy(true)
    try {
      const { opId } = await api<{ opId: string }>(
        `/api/admin/users/${user.id}/reset-desktop`,
        {
          method: "POST",
          body: JSON.stringify({ backup }),
        },
      )
      setNotice("")
      setOperation({ id: opId, label: tr("Desktop reset for {0}", user.email) })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("reset failed"))
    } finally {
      setBusy(false)
    }
  }

  async function factoryReset(body: {
    confirm: string
    password: string
    backup: boolean
  }) {
    setError("")
    setBusy(true)
    try {
      const { opId } = await api<{ opId: string }>("/api/factory-reset", {
        method: "POST",
        body: JSON.stringify(body),
      })
      setNotice("")
      setOperation({ id: opId, label: tr("Factory reset") })
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : tr("factory reset failed"),
      )
      throw caught
    } finally {
      setBusy(false)
    }
  }

  const daily = usage?.daily ?? []
  const running = users.filter((row) => row.desktop === "running").length

  const header = (
    <>
      {error ? (
        <Alert severity="error" onClose={() => setError("")}>
          {error}
        </Alert>
      ) : null}
      {notice ? (
        <Alert severity="success" onClose={() => setNotice("")}>
          {notice}
        </Alert>
      ) : null}
      {operation && <output>{operation.label}{tr(" in progress…")}</output>}
      {dataTab && (accounts.error || codes.error || stats.error) && (
        <Alert
          severity="warning"
          action={<Button onClick={reload}>{tr("Retry")}</Button>}
        >
          {[
            accounts.error && tr("Accounts"),
            codes.error && "Invitations",
            stats.error && tr("Usage"),
          ]
            .filter(Boolean)
            .join(", ")}{" "}
          {tr("unavailable.")}
        </Alert>
      )}
      {invite && tab === "people" ? (
        <Alert
          severity="info"
          onClose={() => setInvite("")}
          action={
            <Button
              size="small"
              variant="text"
              startIcon={<ContentCopyIcon />}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(invite)
                  setCopy("Copied.")
                } catch {
                  setCopy("Select the code and copy it manually.")
                }
              }}
            >
              {tr("Copy")}
            </Button>
          }
        >
          {tr("Invite code: ")}<code>{invite}</code> <output>{copy}</output>
        </Alert>
      ) : null}
    </>
  )

  const dayStrip =
    tab === "people" || tab === "usage" ? (
      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        sx={{ flexWrap: "wrap", rowGap: 1 }}
      >
        {([7, 30, 90] as const).map((value) => (
          <Button
            key={value}
            aria-pressed={days === value}
            aria-label={tr("Last {0} days", value)}
            variant={days === value ? "contained" : "outlined"}
            onClick={() => setDays(value)}
          >
            {value}d
          </Button>
        ))}
        <Box sx={{ flex: 1 }} />
        {stats.loading ? (
          <output>{tr("Loading usage…")}</output>
        ) : usage ? (
          <>
            <Chip size="small">
              {formatTokenCount(usage.totals.totalTokens)}{tr(" tokens")}
            </Chip>
            <Chip size="small">{usage.totals.calls}{tr(" calls")}</Chip>
          </>
        ) : null}
        <Button disabled={loading || stats.loading || busy} onClick={reload}>
          {tr("Refresh")}
        </Button>
      </Stack>
    ) : null

  const panels = (
    <>
      {tab === "people" && !accounts.error ? (
        <PeopleTab
          meId={meId}
          users={users}
          invites={invites}
          invitesUnavailable={codes.error}
          usageReady={!!usage}
          daily={daily}
          days={days}
          loading={loading}
          busy={busy || !!operation || loading}
          selectedId={selectedId}
          onSelect={setSelected}
          onAct={act}
          onCreateInvite={createInvite}
          onCopyInvite={async (code) => {
            try {
              await navigator.clipboard.writeText(code)
              setNotice(tr("Invitation copied."))
            } catch {
              setError(
                tr("Clipboard unavailable. Select the invitation code and copy it manually."),
              )
            }
          }}
          onResetDesktop={resetDesktop}
        />
      ) : null}
      {tab === "usage" && !stats.error && !accounts.error ? (
        <UsageTab
          users={users}
          daily={daily}
          loading={loading || stats.loading}
          usage={usage}
          selectedId={selectedId}
          onSelect={setSelected}
        />
      ) : null}
      {tab === "improvements" ? <Improvements /> : null}
      {tab === "updates" ? <Updates /> : null}
      {tab === "scaling" && scalingPilot ? <Scaling /> : null}
      {teamMounted || tab === "team" ? (
        <Stack
          spacing={1.5}
          sx={tab === "team" ? undefined : { display: "none" }}
        >
          <TeamTab
            adminBusy={busy || !!operation}
            onFactoryReset={factoryReset}
          >
            {tab === "team" && <TeamPacks />}
          </TeamTab>
        </Stack>
      ) : null}
    </>
  )

  return (
    <div className="ob-scroll ob-admin">
      <Stack spacing={1.5} className="ob-admin-inner">
        <div className="ob-admin-heading">
          <h1>Administration</h1>
          {accounts.data && (
            <span>
              {users.length}{tr(" accounts · ")}{running}{tr(" desktops running")}
            </span>
          )}
        </div>
        <nav aria-label="Administration">
          {ADMIN_TABS.filter(
            (entry) => scalingPilot || entry.value !== "scaling",
          ).map((entry) => (
            <button
              key={entry.value}
              type="button"
              data-ob-nav-tab={`admin:${entry.value}`}
              aria-current={tab === entry.value ? "page" : undefined}
              onClick={() => selectTab(entry.value)}
            >
              {entry.icon}
              {tr.fr ? ({ people: "Utilisateurs", usage: "Utilisation", improvements: "Améliorations", team: "Équipe", updates: "Mises à jour", scaling: "Mise à l’échelle" })[entry.value] : entry.label}
            </button>
          ))}
        </nav>
        {header}
        {dayStrip}
        {panels}
      </Stack>
    </div>
  )
}

// A late reply must never replace the current date range or a post-write refresh.
function useAdminRead<T>(path: string | null, refresh: number) {
  const key = path ? `${path}:${refresh}` : ""
  const [result, setResult] = useState<{
    key: string
    data: T | null
    error: boolean
  }>()
  useEffect(() => {
    if (!path) return
    let active = true
    api<T>(path).then(
      (data) => {
        if (active) setResult({ key, data, error: false })
      },
      () => {
        if (active) setResult({ key, data: null, error: true })
      },
    )
    return () => {
      active = false
    }
  }, [key, path])
  return result?.key === key
    ? { ...result, loading: false }
    : { data: null, error: false, loading: !!path }
}
