import { sourceText } from "./translate"
import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useState } from "react"
import { SitesPanel } from "./SitesPanel"
import { WorkersShortcut } from "./Workers"
import { api } from "./api"
import { Chip } from "./chip"
import { useDirtyFlag } from "./dirty-form"
import { type InstalledPluginInfo, usePlugins } from "./plugin-ui"
import Stack from "./stack"
import TextField from "./TextField"

type PagesStatus = {
  pages: {
    pluginId: string
    running: boolean
    // Additive: absent from an older control plane.
    alwaysOn?: boolean
    starting?: boolean
  }[]
  desktop: "starting" | "running" | "sleeping"
  pagesOrigin: boolean
}

// The state chip of a public endpoint's page server. An always-on server is
// "starting" while it boots and never "idle": staying up is what it is for.
export function pageStateLabel(
  page: { running: boolean; alwaysOn?: boolean; starting?: boolean } | null,
  desktop: string, tr = sourceText
) {
  if (!page) return desktop
  if (page.running) return page.alwaysOn ? tr("always on") : "running"
  if (page.starting) return "starting"
  if (!page.alwaysOn) return "idle"
  // Asleep is the expected state of an always-on server on a sleeping
  // desktop, not a fault with the server.
  return desktop === "running" ? tr("always on · down") : tr("always on · asleep")
}

type WebhookState = { enabled: boolean; secured: boolean; path: string }

function EndpointCard({
  plugin,
  server,
  desktop,
}: {
  plugin: InstalledPluginInfo
  server: PagesStatus["pages"][number] | null
  desktop: string
}) {
  const { tr } = useDashboardText()
  const running = server?.running ?? null
  const [state, setState] = useState<WebhookState | null>(null)
  const [secret, setSecret] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [test, setTest] = useState("")
  useDirtyFlag(!!secret || busy)

  useEffect(() => {
    api<WebhookState>(
      `/api/plugins/installed/${encodeURIComponent(plugin.pluginId)}/webhook`,
    )
      .then((body) => setState(body.enabled ? body : null))
      .catch(() => setError(tr("could not load the endpoint state")))
  }, [plugin.pluginId])

  async function saveSecret(action: "save" | "remove") {
    if (busy || !state) return
    const next = action === "remove" ? "" : secret.trim()
    if (action === "save" && !next) return
    if (
      action === "remove" &&
      (!state.secured ||
        !window.confirm(
          tr("Remove the secret for {0}? Anyone with the URL will be able to call this endpoint without the secret.", plugin.pluginId),
        ))
    )
      return
    setBusy(true)
    setTest("")
    setError("")
    try {
      const body = await api<{ secured: boolean }>(
        `/api/plugins/installed/${encodeURIComponent(plugin.pluginId)}/webhook`,
        { method: "POST", body: JSON.stringify({ secret: next }) },
      )
      setState((prev) => (prev ? { ...prev, secured: body.secured } : prev))
      if (action === "save") setSecret("")
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("could not save"))
    } finally {
      setBusy(false)
    }
  }

  function generateSecret() {
    const bytes = new Uint8Array(24)
    crypto.getRandomValues(bytes)
    setSecret(
      Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
    )
  }

  async function runTest(url: string) {
    if (
      busy ||
      !window.confirm(
        tr("Send a real GET request to {0} without a secret? This may wake the desktop and trigger plugin actions. Protected endpoints may reject it.", plugin.pluginId),
      )
    )
      return
    setBusy(true)
    setTest("")
    setError("")
    try {
      const response = await fetch(url, {
        credentials: "omit",
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(35000),
      })
      void response.body?.cancel().catch(() => {})
      setTest(
        response.type === "opaqueredirect"
          ? tr("The endpoint redirected the request. The redirect was not followed.")
          : tr("Test request answered HTTP {0}", response.status),
      )
    } catch {
      setTest(
        tr("No response received. The plugin may still have processed the request."),
      )
    } finally {
      setBusy(false)
    }
  }

  if (!state) {
    return error ? <Alert severity="error">{error}</Alert> : null
  }
  const url = `${window.location.origin}${state.path}`
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack spacing={1.5}>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          justifyContent="space-between"
          sx={{ flexWrap: "wrap", gap: 1 }}
        >
          <Stack direction="row" spacing={1} alignItems="center">
            <Typography variant="subtitle1">{plugin.name}</Typography>
            <Chip
              label={state.secured ? tr("secret-protected") : "public"}
              size="small"
              color={state.secured ? "success" : undefined}
            />
            <Chip
              label={pageStateLabel(server, desktop, tr)}
              size="small"
              color={running ? "primary" : undefined}
            />
          </Stack>
          <Typography variant="caption" color="textSecondary">
            {plugin.pluginId}
          </Typography>
        </Stack>
        {plugin.description ? (
          <Typography variant="body2" color="textSecondary">
            {plugin.description}
          </Typography>
        ) : null}
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ flexWrap: "wrap", gap: 1 }}
        >
          <TextField
            label={tr("Endpoint URL")}
            value={url}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
            onChange={() => {}}
            sx={{ flexGrow: 1, minWidth: 240 }}
          />
          <Button
            disabled={busy}
            onClick={() => void navigator.clipboard.writeText(url)}
          >
            {tr("Copy")}
          </Button>
          <Button disabled={busy} onClick={() => void runTest(url)}>
            {tr("Test")}
          </Button>
        </Stack>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{ flexWrap: "wrap", gap: 1 }}
        >
          <TextField
            label={
              state.secured
                ? tr("New secret (blank keeps protection)")
                : tr("Optional secret")
            }
            value={secret}
            disabled={busy}
            type="password"
            onChange={(event) => setSecret(event.currentTarget.value)}
            sx={{ flexGrow: 1, minWidth: 240 }}
          />
          <Button disabled={busy} onClick={generateSecret}>
            {tr("Generate")}
          </Button>
          <Button
            variant="contained"
            disabled={busy || !secret.trim()}
            onClick={() => void saveSecret("save")}
          >
            {state.secured ? tr("Replace") : tr("Set")}
          </Button>
          {state.secured ? (
            <Button
              disabled={busy}
              color="error"
              onClick={() => void saveSecret("remove")}
            >
              {tr("Remove")}
            </Button>
          ) : null}
        </Stack>
        <Typography variant="caption" color="textSecondary">
          {tr("Requests wake the desktop if it is asleep and are forwarded to the plugin like a normal web server (pages, APIs, streams, WebSockets). With a secret set, callers authenticate via the X-Open-Bot-Webhook-Secret header or ?secret= query parameter. Append ?ob_async=1 to the URL to answer 202 and process in the background.")}
        </Typography>
        {test ? <Typography variant="body2">{test}</Typography> : null}
        {error ? <Alert severity="error">{error}</Alert> : null}
      </Stack>
    </Paper>
  )
}

export function Endpoints({
  fr = false,
  onWorkers,
}: { fr?: boolean; onWorkers?: () => void } = {}) {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const {
    plugins,
    identityKey,
    status: pluginsStatus,
    error: pluginsError,
    refresh: refreshPlugins,
  } = usePlugins()
  const [status, setStatus] = useState<PagesStatus | null>(null)
  const [error, setError] = useState("")

  const loadStatus = useCallback(() => {
    setError("")
    api<PagesStatus>("/api/pages")
      .then(setStatus)
      .catch(() => setError(liveText.current.tr("could not load the endpoint status")))
  }, [liveText])

  useEffect(() => {
    loadStatus()
  }, [loadStatus])

  const endpoints = plugins.filter(
    (plugin) =>
      plugin.enabled && plugin.manifest.dashboard?.pages?.public === true,
  )

  return (
    <Stack spacing={2}>
      {identityKey && <SitesPanel key={`sites/${identityKey}`} fr={fr} />}
      {onWorkers && <WorkersShortcut fr={fr} onClick={onWorkers} />}
      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        justifyContent="space-between"
      >
        <Typography variant="h6" component="h1">
          {tr("Public page endpoints")}
        </Typography>
        {status ? (
          <Chip
            size="small"
            label={tr("desktop {0}", status.desktop)}
            color={status.desktop === "running" ? "primary" : undefined}
          />
        ) : null}
      </Stack>
      <Typography variant="body2" color="textSecondary">
        {tr("Every plugin that opted into a public endpoint (dashboard.pages.public). Each URL is reachable from the internet, wakes the desktop on request, and forwards to the plugin's server.")}
      </Typography>
      {status && !status.pagesOrigin ? (
        <Alert severity="info">
          {tr("Plugin app tabs cannot use the microphone/camera: no dedicated pages origin is configured. Set OPEN_BOT_PAGES_ORIGIN to an https host that reaches this control plane to enable device access.")}
        </Alert>
      ) : null}
      {error ? <Alert severity="error">{error}</Alert> : null}
      {pluginsStatus === "loading" ? (
        <Box aria-busy="true">
          <CircularProgress size={1} />
        </Box>
      ) : null}
      {pluginsStatus === "error" ? (
        <Alert
          severity="error"
          action={
            <Button size="small" onClick={() => void refreshPlugins()}>
              {tr("Retry")}
            </Button>
          }
        >
          {pluginsError || tr("The installed plugin list did not load.")}
        </Alert>
      ) : null}
      {pluginsStatus === "ready" && endpoints.length === 0 ? (
        <Alert severity="info">
          {tr("No plugins expose a public page endpoint. Plugins opt in by declaring dashboard.pages.public: true in their manifest.")}
        </Alert>
      ) : null}
      {endpoints.map((plugin) => (
        <EndpointCard
          key={plugin.pluginId}
          plugin={plugin}
          server={
            status?.pages.find((page) => page.pluginId === plugin.pluginId) ??
            null
          }
          desktop={status?.desktop ?? "unknown"}
        />
      ))}
    </Stack>
  )
}
