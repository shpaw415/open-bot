import Alert from "@shpaw415/mui-lite/Alert"
import AutoComplete from "@shpaw415/mui-lite/AutoComplete"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import {
  List,
  ListItem,
  ListItemIcon,
  ListItemText,
} from "@shpaw415/mui-lite/List"
import Paper from "@shpaw415/mui-lite/Paper"
import Select from "@shpaw415/mui-lite/Select"
import Skeleton from "@shpaw415/mui-lite/Skeleton"
import TextField from "@shpaw415/mui-lite/TextField"
import Typography from "@shpaw415/mui-lite/Typography"
import type { Terminal } from "@xterm/xterm"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { api, isTeamLockedError, waitForDesktop } from "./api"
import { Chip } from "./chip"
import { useMobile } from "./hooks"
import {
  CheckCircleIcon,
  ContentCopyIcon,
  LoginIcon,
  LogoutIcon,
  OpenInNewIcon,
  RefreshIcon,
  SendIcon,
} from "./icons"
import Stack from "./stack"
import "@xterm/xterm/css/xterm.css"

type AuthMethod = { type?: string; label?: string }
type ProviderAuth = Record<string, AuthMethod[]>
type CatalogEntry = { id: string; name: string }
type ProviderOption = { id: string; label: string }
type CliProviderItem = {
  id: string
  label: string
  description: string
  installed: boolean | null
  loggedIn: boolean | null
  account: string | null
  models: { id: string; name: string }[]
  // How this CLI's sign-in completes (null on an older control plane).
  loginHint?: string | null
}

const PROVIDER_PRIORITY = [
  "opencode",
  "openai",
  "github-copilot",
  "google",
  "anthropic",
  "openrouter",
  "vercel",
]

function LoginTerminal({
  loginId,
  onExit,
}: {
  loginId: string
  onExit: (code: number | null) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [urls, setUrls] = useState<string[]>([])
  const [callbackUrl, setCallbackUrl] = useState("")
  const [relayBusy, setRelayBusy] = useState(false)
  const [relayError, setRelayError] = useState("")
  const [relayNote, setRelayNote] = useState("")
  const mobile = useMobile()
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let term: Terminal | null = null
    let fit: { fit: () => void } | null = null
    let ws: WebSocket | null = null
    let disposed = false
    let sawExit = false
    setUrls([])
    setRelayError("")
    setRelayNote("")
    const fitHost = () => {
      try {
        fit?.fit()
      } catch {
        // host not laid out yet
      }
    }
    const observer = new ResizeObserver(() => fitHost())
    observer.observe(host)
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ])
      if (disposed) return
      term = new Terminal({
        cursorBlink: true,
        fontSize: 13,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        theme: {
          background: "#111111",
          foreground: "#e6e6e6",
          cursor: "#e6e6e6",
        },
        scrollback: 1000,
      })
      const addon = new FitAddon()
      fit = addon
      term.loadAddon(addon)
      term.open(host)
      fitHost()
      const cols = term.cols || 80
      const rows = term.rows || 24
      const proto = location.protocol === "https:" ? "wss:" : "ws:"
      ws = new WebSocket(
        `${proto}//${location.host}/api/providers/login/${loginId}/tty?cols=${cols}&rows=${rows}`,
      )
      ws.binaryType = "arraybuffer"
      ws.onopen = () => {
        fitHost()
        term?.focus()
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              op: "resize",
              cols: term?.cols || cols,
              rows: term?.rows || rows,
            }),
          )
        }
      }
      ws.onmessage = (event) => {
        if (typeof event.data === "string") {
          try {
            const body = JSON.parse(event.data) as {
              op?: string
              code?: number | null
              note?: string
              urls?: string[]
            }
            if (body.op === "exit") {
              sawExit = true
              if (body.note) term?.write(`\r\n${body.note}\r\n`)
              onExit(typeof body.code === "number" ? body.code : null)
            }
            if (body.op === "urls" && Array.isArray(body.urls)) {
              setUrls(body.urls.filter((u) => typeof u === "string"))
            }
          } catch {
            // ignore malformed control frames
          }
          return
        }
        const bytes =
          event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : event.data
        term?.write(bytes)
      }
      ws.onerror = () => {
        term?.write("\r\nterminal connection failed\r\n")
      }
      ws.onclose = () => {
        if (!sawExit && !disposed) term?.write("\r\nconnection closed\r\n")
      }
      term.onData((data) => {
        if (ws?.readyState === WebSocket.OPEN)
          ws.send(new TextEncoder().encode(data))
      })
      term.onResize(({ cols: nextCols, rows: nextRows }) => {
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({ op: "resize", cols: nextCols, rows: nextRows }),
          )
        }
      })
      requestAnimationFrame(() => fitHost())
    })()
    return () => {
      disposed = true
      observer.disconnect()
      ws?.close()
      term?.dispose()
    }
  }, [loginId, onExit])

  async function deliverCallback() {
    const url = callbackUrl.trim()
    if (!url) return
    setRelayBusy(true)
    setRelayError("")
    setRelayNote("")
    try {
      const body = await api<{ delivered: boolean; status: number }>(
        `/api/providers/login/${encodeURIComponent(loginId)}/callback`,
        { method: "POST", body: JSON.stringify({ url }) },
      )
      setRelayNote(
        body.status >= 400
          ? `login server answered ${body.status} — check the terminal`
          : "callback delivered — watch the terminal",
      )
    } catch (caught) {
      setRelayError(
        caught instanceof Error ? caught.message : "delivery failed",
      )
    } finally {
      setRelayBusy(false)
    }
  }

  const shownUrls = urls.slice(-3).reverse()
  return (
    <Stack spacing={1} sx={{ flex: 1, minHeight: 0, width: "100%" }}>
      {shownUrls.length > 0 ? (
        <Stack spacing={0.5} sx={{ flexShrink: 0 }}>
          {shownUrls.map((url, index) => (
            <Stack
              key={url}
              direction="row"
              spacing={1}
              sx={{ alignItems: "center", minWidth: 0 }}
            >
              <Button
                size="small"
                variant="contained"
                startIcon={<OpenInNewIcon />}
                onClick={() => window.open(url, "_blank", "noopener")}
                sx={{ flexShrink: 0 }}
              >
                {index === 0 ? "Open sign-in page" : "Open"}
              </Button>
              <Button
                size="small"
                variant="text"
                startIcon={<ContentCopyIcon />}
                onClick={() =>
                  void navigator.clipboard
                    ?.writeText(url)
                    .catch(() => undefined)
                }
                sx={{ flexShrink: 0 }}
              >
                Copy link
              </Button>
              <Typography
                variant="caption"
                color="textSecondary"
                sx={{
                  flex: 1,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {url}
              </Typography>
            </Stack>
          ))}
        </Stack>
      ) : null}
      <div ref={hostRef} className="ob-tty" />
      <Stack spacing={0.5} sx={{ flexShrink: 0 }}>
        <Typography variant="caption" color="textSecondary">
          Browser says “can’t connect to localhost” after sign-in? Copy the
          address-bar URL and deliver it — the login server runs inside your
          desktop.
        </Typography>
        <Stack
          direction={mobile ? "column" : "row"}
          spacing={1}
          sx={{ alignItems: mobile ? "stretch" : "center" }}
        >
          <TextField
            label="Callback URL (localhost)"
            value={callbackUrl}
            placeholder="http://localhost:1455/auth/callback?code=…"
            disabled={relayBusy}
            onChange={(event) => setCallbackUrl(event.currentTarget.value)}
            sx={{ flex: 1, minWidth: 0 }}
          />
          <Button
            size="small"
            variant="outlined"
            startIcon={<SendIcon />}
            disabled={relayBusy || !callbackUrl.trim()}
            onClick={() => void deliverCallback()}
            sx={{ flexShrink: 0 }}
          >
            {relayBusy ? "Delivering…" : "Deliver"}
          </Button>
        </Stack>
        {relayError ? (
          <Alert severity="error" onClose={() => setRelayError("")}>
            {relayError}
          </Alert>
        ) : null}
        {relayNote ? (
          <Alert severity="success" onClose={() => setRelayNote("")}>
            {relayNote}
          </Alert>
        ) : null}
      </Stack>
    </Stack>
  )
}

function mergedOptions(
  catalog: CatalogEntry[],
  authIds: string[],
  connected: string[],
): ProviderOption[] {
  const byId = new Map<string, string>()
  for (const item of catalog) byId.set(item.id, item.name)
  for (const id of authIds) if (!byId.has(id)) byId.set(id, id)
  const connectedSet = new Set(connected)
  const rank = (id: string) => {
    if (connectedSet.has(id)) return 0
    return PROVIDER_PRIORITY.includes(id) ? 1 : 2
  }
  return [...byId]
    .map(([id, name]) => ({ id, label: name }))
    .sort((a, b) => {
      const byRank = rank(a.id) - rank(b.id)
      if (byRank !== 0) return byRank
      const byPriority =
        PROVIDER_PRIORITY.indexOf(a.id) - PROVIDER_PRIORITY.indexOf(b.id)
      if (byPriority !== 0) return byPriority
      return a.label.localeCompare(b.label) || a.id.localeCompare(b.id)
    })
}

type CliSubscriptionsProps = {
  items: CliProviderItem[]
  available: boolean
  teamLockedAuth: boolean
  loginBusy: boolean
  mobile: boolean
  onLogin: (id: string) => void
  onLogout: (id: string) => void
}

// The "CLI subscriptions" card: one row per CLI the desktop bridges in.
export function CliSubscriptions({
  items,
  available,
  teamLockedAuth,
  loginBusy,
  mobile,
  onLogin,
  onLogout,
}: CliSubscriptionsProps) {
  return (
    <Paper variant="outlined" sx={{ p: 1.5 }}>
      <Typography variant="subtitle1" sx={{ mb: 0.5 }}>
        CLI subscriptions
      </Typography>
      <Typography variant="body2" color="textSecondary" sx={{ mb: 1.5 }}>
        Claude Code, Muse, Antigravity and Codex cannot plug into OpenCode as model
        APIs — they are standalone agents. Log in with your subscription here
        and the desktop bridges them in as chat providers: the CLI runs its own
        tool loop in the workspace with the same OpenViking MCP tools, the same
        skills, your OpenCode MCP servers, and the ob-* tools on PATH. Only
        OpenCode-native subagents stay behind. Pick the model in the composer
        like any other provider.
      </Typography>
      {!available ? (
        <Alert severity="warning" sx={{ mb: 1.5 }}>
          This desktop image predates the CLI bridge. Rebuild images, then sleep
          and start the desktop.
        </Alert>
      ) : null}
      <Stack spacing={1.5}>
        {items.map((item) => {
          const names = item.models.map((model) => model.name)
          return (
            <Stack
              key={item.id}
              direction={mobile ? "column" : "row"}
              spacing={1}
              sx={{ alignItems: mobile ? "stretch" : "center" }}
            >
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Stack
                  direction="row"
                  spacing={1}
                  sx={{ alignItems: "center" }}
                >
                  <Typography variant="subtitle2">{item.label}</Typography>
                  {item.loggedIn ? (
                    <Chip size="small">
                      {item.account
                        ? `Connected · ${item.account}`
                        : "Connected"}
                    </Chip>
                  ) : item.installed === false ? (
                    <Chip size="small">Not installed</Chip>
                  ) : (
                    <Chip size="small">Not logged in</Chip>
                  )}
                </Stack>
                {/* A CLI that lists what the signed-in plan offers can
                  have dozens of models: name the count and a few. */}
                <Typography variant="caption" color="textSecondary">
                  {names.length > 6
                    ? `${names.length} models · ${names.slice(0, 3).join(" · ")} · …`
                    : names.join(" · ")}
                </Typography>
                {item.loginHint && !item.loggedIn ? (
                  <Typography
                    variant="caption"
                    color="textSecondary"
                    sx={{ display: "block", mt: 0.25 }}
                  >
                    {item.loginHint}
                  </Typography>
                ) : null}
              </Box>
              {teamLockedAuth ? (
                <Typography variant="caption" color="textSecondary">
                  Géré par l’équipe
                </Typography>
              ) : item.loggedIn ? (
                <Button
                  size="small"
                  variant="text"
                  startIcon={<LogoutIcon />}
                  onClick={() => onLogout(item.id)}
                >
                  Log out
                </Button>
              ) : (
                <Button
                  size="small"
                  variant="contained"
                  startIcon={<LoginIcon />}
                  disabled={loginBusy || item.installed === false}
                  onClick={() => onLogin(item.id)}
                >
                  Log in
                </Button>
              )}
            </Stack>
          )
        })}
      </Stack>
      <Typography variant="caption" color="textSecondary" sx={{ mt: 1 }}>
        Login runs in the terminal above (`claude auth login` / `muse login` /
        `agy login` inside your desktop) and ends on its own once you are signed
        in. The credential stays in the desktop — only the login state is
        reflected to OpenCode.
      </Typography>
    </Paper>
  )
}

export function Providers() {
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  const [provider, setProvider] = useState("")
  const [query, setQuery] = useState("")
  const [method, setMethod] = useState("")
  const [auth, setAuth] = useState<ProviderAuth>({})
  const [catalog, setCatalog] = useState<CatalogEntry[]>([])
  const [connected, setConnected] = useState<string[]>([])
  const [disabled, setDisabled] = useState<string[]>([])
  const [loginId, setLoginId] = useState("")
  const [loginBusy, setLoginBusy] = useState(false)
  const [cliItems, setCliItems] = useState<CliProviderItem[]>([])
  const [cliAvailable, setCliAvailable] = useState(true)
  const [teamLockedAuth, setTeamLockedAuth] = useState(false)
  const mobile = useMobile()

  const providerIds = useMemo(
    () => [...Object.keys(auth), ...disabled],
    [auth, disabled],
  )
  const nameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of catalog) map.set(item.id, item.name)
    return map
  }, [catalog])
  const nameOf = useCallback((id: string) => nameById.get(id) ?? id, [nameById])
  const providerOptions = useMemo<ProviderOption[]>(
    () => mergedOptions(catalog, providerIds, connected),
    [catalog, providerIds, connected],
  )
  const methods = provider && auth[provider] ? auth[provider] : []

  async function load() {
    setError("")
    setLoading(true)
    try {
      await api("/api/desktop/start", { method: "POST" })
      await waitForDesktop()
      const body = await api<{
        providers?: {
          catalog?: CatalogEntry[]
          connected?: string[]
          disabled?: string[]
        }
        cliProviders?: { available?: boolean; items?: CliProviderItem[] }
        auth?: ProviderAuth
        team?: { mode?: string; lockedAuth?: boolean }
      }>("/api/providers")
      const nextCatalog = body.providers?.catalog ?? []
      const nextAuth = body.auth ?? {}
      const nextConnected = body.providers?.connected ?? []
      setConnected(nextConnected)
      setDisabled(body.providers?.disabled ?? [])
      setCatalog(nextCatalog)
      setCliItems(body.cliProviders?.items ?? [])
      setCliAvailable(body.cliProviders?.available !== false)
      setAuth(nextAuth)
      setTeamLockedAuth(Boolean(body.team?.lockedAuth))
      const options = mergedOptions(
        nextCatalog,
        [...Object.keys(nextAuth), ...(body.providers?.disabled ?? [])],
        nextConnected,
      )
      if (options.length > 0 && !options.some((item) => item.id === provider)) {
        setProvider(options[0].id)
        setQuery(options[0].label)
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "failed")
    } finally {
      setLoading(false)
    }
  }

  async function startLogin(targetProvider?: string) {
    const picked = targetProvider ?? provider
    if (!picked) {
      setError("pick a provider first")
      return
    }
    setError("")
    setLoginBusy(true)
    try {
      const body = await api<{ id: string }>("/api/providers/login", {
        method: "POST",
        body: JSON.stringify({
          provider: picked,
          method: targetProvider ? undefined : method || undefined,
        }),
      })
      setLoginId(body.id)
    } catch (caught) {
      setError(
        isTeamLockedError(caught)
          ? "Fournisseurs gérés par l’équipe en mode équipe."
          : caught instanceof Error
            ? caught.message
            : "login failed",
      )
    } finally {
      setLoginBusy(false)
    }
  }

  async function logoutProvider(id: string) {
    setError("")
    try {
      const body = await api<{
        ok?: boolean
        output?: string
        note?: string
      }>("/api/providers/logout", {
        method: "POST",
        body: JSON.stringify({ provider: id }),
      })
      if (body.ok === false) {
        setError(body.output?.trim() || "logout failed")
      } else if (body.note) {
        setError(body.note)
      }
      await load()
    } catch (caught) {
      setError(
        isTeamLockedError(caught)
          ? "Fournisseurs gérés par l’équipe en mode équipe."
          : caught instanceof Error
            ? caught.message
            : "logout failed",
      )
    }
  }

  const onLoginExit = useCallback((code: number | null) => {
    if (code !== 0) return
    void api<{
      providers?: { connected?: string[] }
      cliProviders?: { available?: boolean; items?: CliProviderItem[] }
    }>("/api/providers")
      .then((body) => {
        setConnected(body.providers?.connected ?? [])
        setCliItems(body.cliProviders?.items ?? [])
        setCliAvailable(body.cliProviders?.available !== false)
      })
      .catch((caught) =>
        setError(caught instanceof Error ? caught.message : "failed"),
      )
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: initial load only
  useEffect(() => {
    void load()
  }, [])

  return (
    <Stack spacing={1.5} sx={{ width: "100%" }}>
      {error ? (
        <Alert severity="error" onClose={() => setError("")}>
          {error}
        </Alert>
      ) : null}

      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
        <Button
          size="small"
          variant="contained"
          startIcon={<RefreshIcon />}
          onClick={() => void load()}
          disabled={loading}
        >
          {loading ? "Connecting…" : "Connect & reload"}
        </Button>
        <Box sx={{ flex: 1 }} />
        <Typography
          variant="caption"
          color="textSecondary"
          sx={{ alignSelf: "center" }}
        >
          {connected.length} connected
        </Typography>
      </Stack>

      <Stack
        direction={mobile ? "column" : "row"}
        spacing={1.5}
        sx={{ alignItems: "stretch", flex: 1, minHeight: 0 }}
      >
        <Paper
          variant="outlined"
          sx={{
            p: 1.5,
            flex: mobile ? "0 0 auto" : "0 0 340px",
            maxHeight: mobile ? 180 : "none",
            minWidth: 0,
            overflow: "auto",
          }}
        >
          <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1 }}>
            <Typography variant="subtitle1" sx={{ flex: 1 }}>
              Connected
            </Typography>
            <Chip size="small">{connected.length}</Chip>
          </Stack>
          {loading ? (
            <Stack spacing={1}>
              <Skeleton height={32} />
              <Skeleton height={32} />
            </Stack>
          ) : connected.length === 0 ? (
            <Typography variant="body2" color="textSecondary">
              No providers connected yet. Pick one on the right to sign in with
              `opencode auth login`.
            </Typography>
          ) : (
            <List dense disablePadding>
              {connected.map((id, index) => (
                <ListItem
                  key={id}
                  sx={{
                    gap: 1,
                    pr: 1,
                    py: 0.75,
                    alignItems: "center",
                    borderBottom:
                      index < connected.length - 1
                        ? "1px solid var(--mui-palette-divider, rgba(0,0,0,0.12))"
                        : "none",
                  }}
                >
                  <ListItemIcon sx={{ minWidth: 32 }}>
                    <CheckCircleIcon />
                  </ListItemIcon>
                  <ListItemText
                    primary={nameOf(id)}
                    secondary={id}
                    sx={{ flex: 1, minWidth: 0 }}
                    SlotProps={{
                      primary: {
                        sx: {
                          display: "block",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        },
                      },
                      secondary: {
                        sx: {
                          display: "block",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        },
                      },
                    }}
                  />
                  {teamLockedAuth ? (
                    <Typography variant="caption" color="textSecondary">
                      Géré par l’équipe
                    </Typography>
                  ) : (
                    <Button
                      size="small"
                      variant="text"
                      startIcon={<LogoutIcon />}
                      onClick={() => void logoutProvider(id)}
                      sx={{ flexShrink: 0 }}
                    >
                      Log out
                    </Button>
                  )}
                </ListItem>
              ))}
            </List>
          )}
        </Paper>

        <Paper
          variant="outlined"
          sx={{
            p: 1.5,
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <Typography variant="subtitle1" sx={{ mb: 1 }}>
            {teamLockedAuth
              ? "Fournisseurs gérés par l’équipe"
              : "Add provider"}
          </Typography>
          {teamLockedAuth ? (
            <Typography variant="body2" color="textSecondary">
              En mode équipe, les fournisseurs OpenCode sont configurés par
              l’admin (Admin → Équipe). Les fournisseurs partagés apparaissent
              dans la liste « Connected » de chaque desktop.
            </Typography>
          ) : (
            <>
              <Typography variant="body2" color="textSecondary" sx={{ mb: 1 }}>
                Chat models come from the providers connected here.
              </Typography>
              <Stack spacing={1.5} sx={{ flex: 1, minHeight: 0 }}>
                {loading ? (
                  <Stack spacing={1}>
                    <Skeleton height={44} />
                    <Skeleton height={44} />
                  </Stack>
                ) : providerOptions.length === 0 ? (
                  <Typography variant="body2" color="textSecondary">
                    Press “Connect & reload” to list provider ids.
                  </Typography>
                ) : (
                  <>
                    <AutoComplete
                      options={providerOptions}
                      value={query}
                      onChange={(event) => setQuery(event.currentTarget.value)}
                      onFilter={(opt, input) => {
                        const needle = input.trim().toLowerCase()
                        if (!needle) return true
                        return (
                          opt.label.toLowerCase().includes(needle) ||
                          opt.id.toLowerCase().includes(needle)
                        )
                      }}
                      formatInput={(opt) => opt.label}
                      onSelect={(opt) => {
                        setProvider(opt.id)
                        setMethod("")
                        setQuery(opt.label)
                      }}
                      SlotProps={{
                        input: {
                          id: "ob-provider-ac",
                          label: "Provider",
                          sx: { width: "100%" },
                          variant: "outlined",
                        },
                        listButton: { className: "ob-provider-ac" },
                      }}
                      listItemRender={(opt) => (
                        <Stack
                          direction="row"
                          spacing={1}
                          sx={{ alignItems: "center", minWidth: 0 }}
                        >
                          <Typography variant="body2" sx={{ flexShrink: 0 }}>
                            {opt.label}
                          </Typography>
                          {opt.id !== opt.label ? (
                            <Typography
                              variant="caption"
                              color="textSecondary"
                              sx={{
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {opt.id}
                            </Typography>
                          ) : null}
                        </Stack>
                      )}
                    />
                    {methods.length > 0 ? (
                      <Select
                        name="method"
                        label="Method (optional)"
                        value={method}
                        onSelect={setMethod}
                      >
                        {[
                          <option key="default" value="">
                            default
                          </option>,
                          ...methods.map((item, index) => (
                            <option
                              key={`${item.label ?? item.type ?? index}`}
                              value={item.label ?? item.type ?? ""}
                            >
                              {item.label ?? item.type ?? `method ${index + 1}`}
                            </option>
                          )),
                        ]}
                      </Select>
                    ) : (
                      <Typography variant="caption" color="textSecondary">
                        No OAuth sign-in for this one — the terminal asks for an
                        API key and stores it.
                      </Typography>
                    )}
                  </>
                )}
                <Button
                  variant="contained"
                  startIcon={<LoginIcon />}
                  onClick={() => void startLogin()}
                  disabled={!provider || loginBusy}
                >
                  {loginBusy ? "Starting…" : "opencode auth login"}
                </Button>

                <Box
                  sx={{
                    flex: 1,
                    minHeight: mobile ? 220 : 280,
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  {loginId ? (
                    <LoginTerminal loginId={loginId} onExit={onLoginExit} />
                  ) : (
                    <Typography variant="body2" color="textSecondary">
                      Start login to open the terminal.
                    </Typography>
                  )}
                </Box>
                <Typography variant="caption" color="textSecondary">
                  Keys go straight through to `opencode auth login` in your
                  desktop. A success restarts OpenCode.
                </Typography>
              </Stack>
            </>
          )}
        </Paper>
      </Stack>

      <CliSubscriptions
        items={cliItems}
        available={cliAvailable}
        teamLockedAuth={teamLockedAuth}
        loginBusy={loginBusy}
        mobile={mobile}
        onLogin={(id) => void startLogin(id)}
        onLogout={(id) => void logoutProvider(id)}
      />
    </Stack>
  )
}
