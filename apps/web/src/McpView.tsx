import { sourceText } from "./translate"
import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import Switch from "@shpaw415/mui-lite/Switch"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import {
  ConfigItemCard,
  EmptyState,
  GhostCards,
  ItemAvatar,
  PluginBadge,
} from "./ConfigList"
import { ConfigSection } from "./ConfigSection"
import { Chip } from "./chip"
import {
  type DirectoryGroup,
  DirectorySection,
  useCollapsedDirs,
} from "./directory-sections"
import { useDirtyFlag } from "./dirty-form"
import { confirmDiscard, snapshotDirty } from "./discard-guard"
import { useEventStream } from "./hooks"
import { HubIcon } from "./icons"
import Stack from "./stack"
import TextField from "./TextField"
import { Tip } from "./Tip"

type McpServer = {
  name: string
  type: "local" | "remote"
  target: string
  command?: string[]
  url?: string
  environment?: Record<string, string>
  headers?: Record<string, string>
  enabled: boolean
  status:
    | "connected"
    | "disabled"
    | "failed"
    | "needs_auth"
    | "needs_client_registration"
    | "unknown"
  error: string | null
  plugin?: { id: string; name: string } | null
}

function statusMeta(tr: ReturnType<typeof useDashboardText>["tr"]): Record<
  McpServer["status"],
  { label: string; color?: "success" | "warning" | "error" }
> {
  return {
    connected: { label: tr("Connected"), color: "success" },
    disabled: { label: tr("Disabled") },
    failed: { label: tr("Failed"), color: "error" },
    needs_auth: { label: tr("Needs auth"), color: "warning" },
    needs_client_registration: { label: tr("Needs client"), color: "warning" },
    unknown: { label: tr("Unknown") },
  }
}

type Draft = {
  previousName: string
  name: string
  type: "local" | "remote"
  command: string
  url: string
  environment: string
  headers: string
}

const emptyDraft: Draft = {
  previousName: "",
  name: "",
  type: "local",
  command: "",
  url: "",
  environment: "",
  headers: "",
}

type CatalogDir = { id: string; kind: string; label: string; position: number }


function parseStringMap(text: string, label: string, tr = sourceText) {
  if (!text.trim()) return {}
  const parsed = JSON.parse(text) as unknown
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(tr("{0} must be a JSON object", label))
  for (const value of Object.values(parsed as Record<string, unknown>))
    if (typeof value !== "string")
      throw new Error(tr("{0} values must be strings", label))
  return parsed as Record<string, string>
}

export function McpView() {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const [servers, setServers] = useState<McpServer[]>([])
  const [live, setLive] = useState(true)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState("")
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  // The draft as it opened: closing asks before dropping real edits.
  const [pristine, setPristine] = useState<Draft | null>(null)
  const titleId = useId()
  const groupTitleId = useId()
  const moveTitleId = useId()
  const [confirmName, setConfirmName] = useState("")
  const [groupConfirm, setGroupConfirm] = useState("")
  const reloading = useRef(false)
  const [dirs, setDirs] = useState<CatalogDir[]>([])
  const [dirOf, setDirOf] = useState<Map<string, string>>(new Map())
  const [groupDraft, setGroupDraft] = useState<{
    id: string | null
    label: string
  } | null>(null)
  const [moveServer, setMoveServer] = useState<string | null>(null)
  const groupDirty =
    !!groupDraft &&
    groupDraft.label !== (dirs.find((d) => d.id === groupDraft.id)?.label ?? "")
  useDirtyFlag(groupDirty || snapshotDirty(pristine, draft))
  function closeGroup() {
    if (!busy && (!groupDirty || confirmDiscard())) setGroupDraft(null)
  }
  const [collapsed, toggleCollapsed] = useCollapsedDirs("ob.dirs.collapsed.mcp")

  const loadDirs = useCallback(async () => {
    try {
      const body = await api<{
        dirs?: CatalogDir[]
        items?: { name: string; dirId: string }[]
      }>("/api/catalog/dirs?kind=mcp")
      setDirs(body.dirs ?? [])
      setDirOf(
        new Map((body.items ?? []).map((item) => [item.name, item.dirId])),
      )
    } catch {
      setDirs([])
      setDirOf(new Map())
    }
  }, [])

  const load = useCallback(async () => {
    if (reloading.current) return
    reloading.current = true
    setLoading(true)
    try {
      const body = await api<{ servers?: McpServer[]; live?: boolean }>(
        "/api/mcp",
      )
      setServers(body.servers ?? [])
      setLive(body.live !== false)
      setError("")
    } catch (caught) {
      setLive(false)
      setServers([])
      setError(
        caught instanceof Error ? caught.message : liveText.current.tr("failed to load MCP servers"),
      )
    } finally {
      setLoading(false)
      reloading.current = false
    }
  }, [liveText])

  useEffect(() => {
    void load()
    void loadDirs()
  }, [load, loadDirs])

  const { subscribe } = useEventStream(true)
  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "mcp.changed") void load()
      if (event.type === "catalog.changed") void loadDirs()
    })
  }, [subscribe, load, loadDirs])

  function openNew() {
    setError("")
    setSaved("")
    setConfirmName("")
    setDraft(emptyDraft)
    setPristine(emptyDraft)
  }

  function openEdit(server: McpServer) {
    setError("")
    setSaved("")
    setConfirmName("")
    const next: Draft = {
      previousName: server.name,
      name: server.name,
      type: server.type,
      command:
        server.type === "local"
          ? (server.command ?? []).join(" ") || server.target
          : "",
      url: server.type === "remote" ? (server.url ?? server.target) : "",
      environment: server.environment
        ? JSON.stringify(server.environment, null, 2)
        : "",
      headers: server.headers ? JSON.stringify(server.headers, null, 2) : "",
    }
    setDraft(next)
    setPristine(next)
  }

  /** Escape, backdrop and Cancel share this: real edits ask first. */
  function requestClose() {
    if (busy) return
    if (
      snapshotDirty(
        pristine as Record<string, unknown> | null,
        (draft ?? null) as Record<string, unknown> | null,
      ) &&
      !confirmDiscard()
    )
      return
    setDraft(null)
    setPristine(null)
  }

  async function save() {
    if (!draft) return
    setError("")
    setSaved("")
    setBusy(true)
    try {
      let environment: Record<string, string> | undefined
      let headers: Record<string, string> | undefined
      try {
        if (draft.type === "local")
          environment = parseStringMap(draft.environment, "Environment", tr)
        else headers = parseStringMap(draft.headers, "Headers", tr)
      } catch (caught) {
        throw new Error(
          caught instanceof Error ? caught.message : tr("invalid JSON"),
        )
      }
      const name = draft.name.trim()
      const existing = servers.find((entry) => entry.name === name)
      if (existing && !draft.previousName)
        throw new Error(
          tr("This name is in use. Edit the existing server instead."),
        )
      const server =
        draft.type === "local"
          ? {
              type: "local",
              command:
                existing?.command && draft.command === pristine?.command
                  ? existing.command
                  : draft.command.trim().split(/\s+/).filter(Boolean),
              environment: Object.keys(environment ?? {}).length
                ? environment
                : undefined,
            }
          : {
              type: "remote",
              url: draft.url.trim(),
              headers: Object.keys(headers ?? {}).length ? headers : undefined,
            }
      await api("/api/mcp", {
        method: "PUT",
        body: JSON.stringify({
          name,
          server: { ...server, enabled: existing?.enabled ?? true },
        }),
      })
      setDraft(null)
      setPristine(null)
      setSaved(tr("Saved. OpenCode restarts to pick up the change."))
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("save failed"))
    } finally {
      setBusy(false)
    }
  }

  async function toggle(server: McpServer, enable: boolean) {
    setError("")
    setSaved("")
    setBusy(true)
    try {
      await api(
        `/api/mcp/${encodeURIComponent(server.name)}/${enable ? "enable" : "disable"}`,
        {
          method: "POST",
        },
      )
      setSaved(tr("Saved. OpenCode restarts to pick up the change."))
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("change failed"))
    } finally {
      setBusy(false)
    }
  }

  async function remove(name: string) {
    setError("")
    setSaved("")
    setBusy(true)
    try {
      await api(`/api/mcp/${encodeURIComponent(name)}`, { method: "DELETE" })
      setConfirmName("")
      setSaved(tr("Removed. OpenCode restarts to pick up the change."))
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("remove failed"))
    } finally {
      setBusy(false)
    }
  }

  async function saveGroup() {
    if (!groupDraft) return
    const label = groupDraft.label.trim()
    if (!label) return
    setBusy(true)
    setError("")
    try {
      if (groupDraft.id) {
        await api(`/api/catalog/dirs/${encodeURIComponent(groupDraft.id)}`, {
          method: "PUT",
          body: JSON.stringify({ label }),
        })
        setSaved(tr("Group renamed."))
      } else {
        await api("/api/catalog/dirs", {
          method: "POST",
          body: JSON.stringify({ kind: "mcp", label }),
        })
        setSaved(tr("Group created. Move servers into it from their card."))
      }
      setGroupDraft(null)
      await loadDirs()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("save failed"))
    } finally {
      setBusy(false)
    }
  }

  async function removeGroup(id: string) {
    setBusy(true)
    setError("")
    try {
      await api(`/api/catalog/dirs/${encodeURIComponent(id)}`, {
        method: "DELETE",
      })
      setGroupConfirm("")
      setSaved(tr("Group removed. Its servers moved to the ungrouped list."))
      await loadDirs()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("remove failed"))
    } finally {
      setBusy(false)
    }
  }

  async function reorderGroups(ids: string[]) {
    setBusy(true)
    setError("")
    try {
      await api("/api/catalog/dirs/reorder", {
        method: "PUT",
        body: JSON.stringify({ kind: "mcp", ids }),
      })
      await loadDirs()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("reorder failed"))
    } finally {
      setBusy(false)
    }
  }

  async function assign(name: string, dirId: string | null) {
    setBusy(true)
    setError("")
    try {
      await api("/api/catalog/dirs/assign", {
        method: "PUT",
        body: JSON.stringify({ kind: "mcp", names: [name], dirId }),
      })
      setMoveServer(null)
      await loadDirs()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("move failed"))
    } finally {
      setBusy(false)
    }
  }

  // Sections: plugin groups (locked) → user groups (position order) →
  // Ungrouped (always last). Grouping is dashboard-side only — it never
  // touches opencode.json.
  const sections = useMemo(() => {
    type Bucket = {
      key: string
      group: DirectoryGroup
      servers: McpServer[]
    }
    const userBuckets = new Map<string, Bucket>()
    for (const dir of dirs)
      userBuckets.set(`dir:${dir.id}`, {
        key: `dir:${dir.id}`,
        group: { id: dir.id, label: dir.label, count: 0 },
        servers: [],
      })
    const pluginBuckets = new Map<string, Bucket>()
    let ungrouped: Bucket | null = null
    const bucketFor = (server: McpServer): Bucket => {
      if (server.plugin) {
        const key = `plugin:${server.plugin.id}`
        let bucket = pluginBuckets.get(key)
        if (!bucket) {
          bucket = {
            key,
            group: {
              id: null,
              label: tr("From {0}", server.plugin.name),
              count: 0,
              locked: true,
              badge: <PluginBadge plugin={server.plugin} />,
            },
            servers: [],
          }
          pluginBuckets.set(key, bucket)
        }
        return bucket
      }
      const dirId = dirOf.get(server.name)
      const bucket = dirId ? userBuckets.get(`dir:${dirId}`) : undefined
      if (bucket) return bucket
      if (!ungrouped)
        ungrouped = {
          key: "ungrouped",
          group: { id: null, label: tr("Ungrouped"), count: 0 },
          servers: [],
        }
      return ungrouped
    }
    for (const server of servers) {
      const bucket = bucketFor(server)
      bucket.servers.push(server)
      bucket.group.count++
    }
    return [
      ...[...pluginBuckets.values()].sort((a, b) =>
        a.group.label.localeCompare(b.group.label),
      ),
      ...userBuckets.values(),
      ...(ungrouped ? [ungrouped] : []),
    ]
  }, [tr, servers, dirs, dirOf])

  const groupActions = (dir: CatalogDir, index: number) => (
    <Stack direction="row" spacing={0.25} alignItems="center">
      <Button
        size="small"
        variant="text"
        disabled={busy || index === 0}
        aria-label={tr("Move {0} up", dir.label)}
        onClick={() => {
          const ids = dirs.map((d) => d.id)
          ;[ids[index - 1], ids[index]] = [ids[index], ids[index - 1]]
          void reorderGroups(ids)
        }}
      >
        ↑
      </Button>
      <Button
        size="small"
        variant="text"
        disabled={busy || index === dirs.length - 1}
        aria-label={tr("Move {0} down", dir.label)}
        onClick={() => {
          const ids = dirs.map((d) => d.id)
          ;[ids[index + 1], ids[index]] = [ids[index], ids[index + 1]]
          void reorderGroups(ids)
        }}
      >
        ↓
      </Button>
      <Button
        size="small"
        variant="text"
        disabled={busy}
        onClick={() => setGroupDraft({ id: dir.id, label: dir.label })}
      >
        {tr("Rename")}
      </Button>
      <Button
        size="small"
        variant="text"
        color="error"
        disabled={busy}
        onClick={() => {
          if (groupConfirm === dir.id) {
            void removeGroup(dir.id)
            return
          }
          setGroupConfirm(dir.id)
        }}
      >
        {groupConfirm === dir.id ? tr("Confirm delete") : tr("Delete")}
      </Button>
    </Stack>
  )

  const serverCard = (server: McpServer) => {
    const statuses = statusMeta(tr)
    const meta = statuses[server.status] ?? statuses.unknown
    const guidance = {
      failed: tr("Check the target and credentials, then refresh status."),
      needs_auth: tr("Sign in with the server provider, then refresh status."),
      needs_client_registration: tr("Register an OAuth client with the provider."),
      unknown: tr("Connection not verified. Refresh status to check again."),
      connected: "",
      disabled: tr("Enable to make tools available."),
    }[server.status]
    const managed = Boolean(server.plugin)
    return (
      <ConfigItemCard
        key={server.name}
        avatar={
          <ItemAvatar tone={managed ? "secondary" : "primary"}>
            <HubIcon width={20} height={20} />
          </ItemAvatar>
        }
        title={server.name}
        badge={
          <Stack direction="row" spacing={0.5} alignItems="center">
            <Tip title={server.error || tr("Status: {0}", meta.label.toLowerCase())}>
              <Chip
                size="small"
                color={meta.color}
                sx={{ height: 22, borderRadius: "8px" }}
              >
                {meta.label}
              </Chip>
            </Tip>
            {server.plugin ? <PluginBadge plugin={server.plugin} /> : null}
          </Stack>
        }
        description={[
          server.type === "remote" ? tr("Remote") : "Local",
          server.target || tr("(no target)"),
          guidance,
          managed && tr("Manage in Plugins"),
        ]
          .filter(Boolean)
          .join(" · ")}
        pluginOwned={managed}
        actions={
          <>
            <Tip
              title={
                managed
                  ? tr("Managed by the {0} plugin — toggle it on the Plugins tab", server.plugin?.name)
                  : server.enabled
                    ? tr("Disable this server")
                    : tr("Enable this server")
              }
            >
              <Switch
                checked={server.enabled}
                disabled={busy || managed || !live}
                onChange={(event) =>
                  void toggle(server, event.currentTarget.checked)
                }
              />
            </Tip>
            {managed ? null : (
              <Button
                size="small"
                variant="text"
                disabled={busy}
                onClick={() => setMoveServer(server.name)}
              >
                {tr("Move")}
              </Button>
            )}
            <Button
              size="small"
              variant="text"
              disabled={busy || managed || !live}
              onClick={() => openEdit(server)}
            >
              {tr("Edit")}
            </Button>
            <Button
              size="small"
              variant="text"
              color="error"
              disabled={busy || managed || !live}
              onClick={() => {
                if (confirmName === server.name) {
                  void remove(server.name)
                  return
                }
                setConfirmName(server.name)
              }}
            >
              {confirmName === server.name ? tr("Confirm delete") : tr("Delete")}
            </Button>
          </>
        }
      />
    )
  }

  // The type picker shows exactly one of Command and URL.
  const connectionTarget = draft && !draft.previousName && tourTarget('mcp.connection')
  return (
    <ConfigSection
      icon={<HubIcon />}
      title={tr("MCP servers")}
      description={tr("Connection status comes from OpenCode. CLI providers connect separately using the servers allowed for each conversation. Changes restart OpenCode.")}
      status={
        !loading && live && servers.length > 0
          ? {
              label: tr("{0} / {1} connected in OpenCode", servers.filter((s) => s.status === "connected").length, servers.length),
            }
          : null
      }
    >
      <Stack spacing={1.5}>
        {error && !draft ? <Alert severity="error">{error}</Alert> : null}
        {saved ? <Alert severity="success">{saved}</Alert> : null}
        <Button {...tourTarget('mcp.refresh')} disabled={busy || loading} onClick={() => void load()}>
          {tr("Refresh status")}
        </Button>
        {!live && !error && (
          <Alert severity="warning">
            {tr("Live status is unavailable. Wait for the desktop to start, then refresh status.")}
          </Alert>
        )}
        {loading && servers.length === 0 ? (
          <>
            <Alert severity="info">
              {tr("Loading MCP servers — this starts your desktop if it was asleep…")}
            </Alert>
            <GhostCards />
          </>
        ) : servers.length === 0 && !live ? null : servers.length === 0 ? (
          <EmptyState
            icon={<HubIcon width={24} height={24} />}
            title={tr("No MCP servers")}
            subtext={tr("Add one below to give the agent more tools. Plugins can bring their own servers.")}
          />
        ) : (
          <Stack spacing={2}>
            {sections.map((section) => {
              const dirIndex =
                section.group.id !== null
                  ? dirs.findIndex((d) => d.id === section.group.id)
                  : -1
              return (
                <DirectorySection
                  key={section.key}
                  sectionKey={section.key}
                  group={
                    section.group.id !== null && dirIndex >= 0
                      ? {
                          ...section.group,
                          actions: groupActions(
                            dirs[dirIndex] as CatalogDir,
                            dirIndex,
                          ),
                        }
                      : section.group
                  }
                  collapsed={collapsed}
                  onToggle={toggleCollapsed}
                  emptyText={
                    section.group.locked
                      ? tr("No servers in this group yet.")
                      : section.group.id !== null
                        ? tr("No servers here — use Move on a server card.")
                        : tr("Everything not in a group lands here.")
                  }
                >
                  {section.servers.map(serverCard)}
                </DirectorySection>
              )
            })}
          </Stack>
        )}
        {draft ? (
          <AccessibleDialog
            open
            uiProtected
            fullWidth
            scroll="paper"
            aria-labelledby={titleId}
            slotProps={{ paper: { sx: { maxWidth: 720, minWidth: "45%" } } }}
            onClose={requestClose}
          >
            <DialogTitle id={titleId}>
              {draft.previousName
                ? tr("Edit {0}", draft.previousName)
                : tr("New MCP server")}
            </DialogTitle>
            <DialogContent>
              <Stack spacing={2} sx={{ mt: 1 }}>
                {error ? <Alert severity="error">{error}</Alert> : null}
                <Typography variant="body2">
                  {draft.type === "local"
                    ? tr("Local runs on your desktop. Separate arguments with spaces; shell quoting is not supported.")
                    : tr("Remote connects to the provider’s HTTP(S) MCP endpoint. Use HTTPS for credentials.")}{" "}
                  {tr("Optional settings take a JSON object with string values. Values are stored in opencode.json.")}
                </Typography>
                <TextField
                  {...(!draft.previousName && tourTarget('mcp.name'))}
                  label={tr("Name")}
                  value={draft.name}
                  placeholder={tr.base === "fr" ? "mon-serveur" : "my-server"}
                  disabled={Boolean(draft.previousName)}
                  onChange={(event) =>
                    setDraft({ ...draft, name: event.currentTarget.value })
                  }
                />
                <Typography variant="caption" color="textSecondary">
                  {tr("Letters, digits, dots, dashes, or underscores — up to 64.")}
                </Typography>
                {draft.previousName ? null : (
                  <Select
                    {...tourTarget('mcp.type')}
                    name="mcp-type"
                    label="Type"
                    value={draft.type}
                    onSelect={(value: string) =>
                      setDraft({ ...draft, type: value as Draft["type"] })
                    }
                  >
                    <option value="local">{tr("Local — run a command")}</option>
                    <option value="remote">{tr("Remote — connect to a URL")}</option>
                  </Select>
                )}
                {draft.type === "local" ? (
                  <TextField
                    {...connectionTarget}
                    label={tr("Command")}
                    value={draft.command}
                    placeholder={tr("npx -y @modelcontextprotocol/server-filesystem /home/agent/workspace")}
                    onChange={(event) =>
                      setDraft({ ...draft, command: event.currentTarget.value })
                    }
                  />
                ) : (
                  <TextField
                    {...connectionTarget}
                    label="URL"
                    value={draft.url}
                    placeholder="https://example.com/mcp"
                    onChange={(event) =>
                      setDraft({ ...draft, url: event.currentTarget.value })
                    }
                  />
                )}
                {draft.type === "local" ? (
                  <TextField
                    label={tr("Environment (JSON, optional)")}
                    value={draft.environment}
                    multiline
                    rows={3}
                    placeholder={'{"API_KEY": "…"}'}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        environment: event.currentTarget.value,
                      })
                    }
                  />
                ) : (
                  <TextField
                    label={tr("Headers (JSON, optional)")}
                    value={draft.headers}
                    multiline
                    rows={3}
                    placeholder={tr("{\"Authorization\": \"Bearer …\"}")}
                    onChange={(event) =>
                      setDraft({ ...draft, headers: event.currentTarget.value })
                    }
                  />
                )}
                <Typography variant="caption" color="textSecondary">
                  {tr("Saving restarts OpenCode. Running threads finish first.")}
                </Typography>
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button variant="text" disabled={busy} onClick={requestClose}>
                {tr("Cancel")}
              </Button>
              <Button
                {...(!draft.previousName && tourTarget('mcp.save'))}
                variant="contained"
                disabled={
                  busy ||
                  !draft.name.trim() ||
                  (draft.type === "local"
                    ? !draft.command.trim()
                    : !draft.url.trim())
                }
                onClick={() => void save()}
              >
                {tr("Save server")}
              </Button>
            </DialogActions>
          </AccessibleDialog>
        ) : null}
        {groupDraft ? (
          <AccessibleDialog
            open
            aria-labelledby={groupTitleId}
            onClose={closeGroup}
          >
            <DialogTitle id={groupTitleId}>
              {groupDraft.id ? tr("Rename group") : tr("New group")}
            </DialogTitle>
            <DialogContent>
              <Stack spacing={2} sx={{ mt: 1 }}>
                {error ? <Alert severity="error">{error}</Alert> : null}
                <TextField
                  {...(!groupDraft.id && tourTarget('mcp.group.name'))}
                  label={tr("Label")}
                  value={groupDraft.label}
                  placeholder={tr("Data sources, Browsers…")}
                  autoFocus
                  onChange={(event) =>
                    setGroupDraft({
                      ...groupDraft,
                      label: event.currentTarget.value,
                    })
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault()
                      void saveGroup()
                    }
                  }}
                />
                <Typography variant="caption" color="textSecondary">
                  {tr("Organization only — groups live in the dashboard and never touch opencode.json.")}
                </Typography>
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button variant="text" disabled={busy} onClick={closeGroup}>
                {tr("Cancel")}
              </Button>
              <Button
                {...(!groupDraft.id && tourTarget('mcp.group.save'))}
                variant="contained"
                disabled={busy || !groupDraft.label.trim()}
                onClick={() => void saveGroup()}
              >
                {groupDraft.id ? tr("Save") : tr("Create group")}
              </Button>
            </DialogActions>
          </AccessibleDialog>
        ) : null}
        {moveServer ? (
          <AccessibleDialog
            open
            aria-labelledby={moveTitleId}
            onClose={() => setMoveServer(null)}
          >
            <DialogTitle id={moveTitleId}>{tr("Move « ")}{moveServer} »</DialogTitle>
            <DialogContent>
              <Stack spacing={2} sx={{ mt: 1 }}>
                <Select
                  name="move-server-dir"
                  label={tr("Group")}
                  value={dirOf.get(moveServer) ?? ""}
                  onSelect={(value: string) => {
                    void assign(moveServer, value || null)
                  }}
                >
                  {[
                    <option key="none" value="">
                      {tr("Ungrouped")}
                    </option>,
                    ...dirs.map((dir) => (
                      <option key={dir.id} value={dir.id}>
                        {dir.label}
                      </option>
                    )),
                  ]}
                </Select>
                <Typography variant="caption" color="textSecondary">
                  {tr("Picking a group moves the server immediately.")}
                </Typography>
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button variant="text" onClick={() => setMoveServer(null)}>
                {tr("Close")}
              </Button>
            </DialogActions>
          </AccessibleDialog>
        ) : null}
        <Stack direction="row" spacing={1}>
          <Button
            variant="contained"
            disabled={busy || loading || !live}
            data-ob-tour="mcp.new"
            onClick={openNew}
          >
            {tr("Add MCP server")}
          </Button>
          <Button
            {...tourTarget('mcp.group')}
            variant="text"
            disabled={busy || loading}
            onClick={() => setGroupDraft({ id: null, label: "" })}
          >
            {tr("New group")}
          </Button>
        </Stack>
      </Stack>
    </ConfigSection>
  )
}
