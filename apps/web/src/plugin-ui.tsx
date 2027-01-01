import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import type { AppearanceState, PluginAppearance } from "../../../packages/plugin-kit/src/appearance"
import Box from "@shpaw415/mui-lite/Box"
import Paper from "@shpaw415/mui-lite/Paper"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useReducer,
  useRef,
} from "react"
import type {
  FileHandler,
  ShellTheme,
} from "../../../packages/plugin-kit/src/shell"
import { api, type PluginDashboardCommands } from "./api"
import { Chip } from "./chip"
import { useEventStream } from "./hooks"
import Stack from "./stack"

export type PluginTextboxManifest = {
  renderers?: {
    type: string
    title: string
    spec: PluginCardSpec[]
    commands?: string[]
  }[]
  commands?: {
    command: string
    title: string
    template: string
  }[]
  buttons?: {
    id: string
    label: string
    template: string
  }[]
  validators?: {
    pattern: string
    message: string
  }[]
  attachments?: {
    accept: string[]
    maxFiles?: number
  }
}

export type PluginCardSpec = {
  kind: string
  text?: string
  label?: string
  value?: string
  hint?: string
  columns?: string[]
  rows?: string[][] | string
  items?: string[] | string
  url?: string
  height?: number
  span?: number
  emptyText?: string
}

// How many grid columns one card claims, clamped to the manifest's 1-4
// range so an out-of-range runtime value can never blow up the grid.
export function cardSpan(card: PluginCardSpec): number {
  const span = typeof card.span === "number" ? Math.floor(card.span) : 1
  if (!Number.isFinite(span) || span < 1) return 1
  return Math.min(span, 4)
}

export type CardBlock =
  | { type: "stats"; cards: PluginCardSpec[] }
  | { type: "single"; card: PluginCardSpec }

// Consecutive stat cards compose into one responsive-columns block; every
// other card stays a full-width block in sequence. Existing manifests (no
// span anywhere) get columns for free instead of a full-width stat stack.
export function cardBlocks(spec: PluginCardSpec[]): CardBlock[] {
  const blocks: CardBlock[] = []
  for (const card of spec) {
    const last = blocks[blocks.length - 1]
    if (card.kind === "stat" && last?.type === "stats") {
      last.cards.push(card)
    } else if (card.kind === "stat") {
      blocks.push({ type: "stats", cards: [card] })
    } else {
      blocks.push({ type: "single", card })
    }
  }
  return blocks
}

export type InstalledPluginInfo = {
  serviceConsumer?: boolean
  serviceInterfaces?: string[]
  dependencyLocks?: {
    consumer: string
    provider: string
    version: string | null
    range: string
    status: string
    optional: boolean
  }[]
  recoveryPoints?: { id: string; version: string; at: number; risky: boolean }[]
  versionPinned?: boolean
  frameRevision?: string
  id: string
  pluginId: string
  version: string
  name: string
  description: string
  author: string
  repo: string
  enabled: boolean
  // A team pack provides this install now (every change is the pack's), or a
  // removed pack left it here (it can only be removed).
  managed?: boolean
  packReleased?: boolean
  source?: "marketplace" | "local"
  localPath?: string | null
  permissions: string[]
  setupCommands?: string[]
  init?: { ranAt: number; ok: boolean; output: string } | null
  usesPluginServer?: boolean
  compatTest?: {
    frameworkVersion: string
    pluginVersion: string
    ranAt: number
    ok: boolean
    summary: string
    failedChecks?: string[]
  } | null
  mentionClashes?: { section: string; owner: string }[]
  shortcuts?: {
    key: string
    kind: "mention" | "command" | "keyboard"
    index: number
    declared: string
    name: string
    source: "automatic" | "agent" | "user"
    undoId?: string
  }[]
  warnings?: string[]
  settingsVersion?: string
  lockedSettings?: string[]
  settings?: Record<string, string>
  updateAvailable?: string | null
  manifest: {
    worker?: { entry: string }
    chat?: { renderers: import("../../../packages/plugin-kit/src/manifest").ChatRenderer[] }
    configs?: {
      key: string
      label: string
      def: string
      type?: "string" | "bool" | "number" | "enum" | "secret"
      options?: string[]
      secret?: boolean
    }[]
    permissions?: {
      dashboardActions?: import("../../../packages/plugin-kit/src/dashboard-actions").DashboardActionName[]
      providerAccounts?: ("read" | "switch")[]
      voice?: boolean
      uiControl?: false | "read" | "act"
      messages?: { read?: boolean }
      modals?: boolean
      presence?: boolean
      vaultRead?: string[]
      desktopShare?: boolean
      vaultCreate?: string[]
    }
    dashboard?: PluginDashboardCommands & {
      nativeCommands?: import("../../../packages/plugin-kit/src/dashboard-actions").NativeCommand[]
      fileHandlers?: FileHandler[]
      resources?: ("pickFile" | "pickFolder" | "share")[]
      themes?: ShellTheme[]
      appearance?: PluginAppearance
      pages?: {
        entry: string
        public?: boolean
      }
      tabs?: {
        id: string
        title: string
        icon?: string
        kind: "page" | "iframe" | "app"
        url?: string
        path?: string
        dataUrl?: string
        pollSeconds?: number
        cards?: PluginCardSpec[]
        extensions?: string[]
      }[]
      mentions?: {
        section: string
        label?: string
        path?: string
      }[]
      // Chat action buttons that open one of the plugin's app pages in a
      // split pane (plugin-actions.tsx, plugin-panel.ts).
      actions?: {
        id: string
        label: string
        icon?: string
        tab: string
        path?: string
        context?: "thread"[]
        width?: number
        badge?: boolean
        threadImages?: boolean
        agentRequests?: boolean
      }[]
      // The plugin's synced database (plugin-db.ts): declared tables.
      database?: {
        tables: {
          name: string
          columns: {
            name: string
            type: string
            primaryKey?: boolean
            notNull?: boolean
            unique?: boolean
            default?: string | number | boolean | null
          }[]
          indexes?: { name: string; columns: string[]; unique?: boolean }[]
        }[]
      }
    }
    textbox?: PluginTextboxManifest
  }
  readme: string | null
  createdAt: number
  updatedAt: number
}

export type InstalledResponse = {
  fileDefaults?: {
    key: string
    name: string
    source: "user" | "agent" | "automatic"
    undoId?: string
    choices: string[]
  }[]
  dock?: { name: string; undoId?: string; choices: string[] }
  layout?: { name: string; undoId?: string; choices: string[] }
  appearance?: AppearanceState
  theme?: { name: string; undoId?: string }
  plugins: InstalledPluginInfo[]
  policy: "manual" | "auto"
  autoUpdate?: "off" | "stable"
  publicOrigin?: string
  configured: boolean
}

/**
 * Load lifecycle of the account-scoped plugin list.
 *
 * - `initial` — no authenticated session yet (or never fetched); nothing loaded.
 * - `loading` — first fetch in flight, no data to show.
 * - `ready` — last fetch succeeded; `plugins` may legitimately be empty.
 * - `error` — last fetch failed. `plugins` still holds the last good list
 *   (possibly empty on first load); the view must offer a retry and must
 *   never render the failure as "no plugins".
 *
 * `refreshing` is true while a background refetch runs on top of `ready`.
 */
export type PluginsStatus = "initial" | "loading" | "ready" | "error"

/**
 * When a plugin-shaped URL must hold as `plugin-pending` instead of being
 * redirected like an unknown path: the first load is in flight, or the first
 * load FAILED with nothing cached — an error is not "absent", so the shell
 * keeps the URL and shows retry. Any success (even empty) decides for real.
 */
export function pluginsAwaitingRoute(
  status: PluginsStatus,
  tabsCount: number,
): boolean {
  return status === "loading" || (status === "error" && tabsCount === 0)
}

export type InstalledPluginsState = {
  fileDefaults?: InstalledResponse["fileDefaults"]
  dock?: InstalledResponse["dock"]
  layout?: InstalledResponse["layout"]
  appearance?: AppearanceState
  theme?: InstalledResponse["theme"]
  plugins: InstalledPluginInfo[]
  policy: "manual" | "auto"
  autoUpdate: "off" | "stable"
  publicOrigin: string
  configured: boolean
  status: PluginsStatus
  refreshing: boolean
  error: string
  /** Account the current data belongs to; null when signed out. Internal. */
  identityKey: string | null
  /** Monotonic request counter for the current identity. Internal. */
  seq: number
}

export const initialPluginsState: InstalledPluginsState = {
  plugins: [],
  policy: "manual",
  autoUpdate: "off",
  publicOrigin: "",
  configured: false,
  status: "initial",
  refreshing: false,
  error: "",
  identityKey: null,
  seq: 0,
}

export type PluginsAction =
  | { type: "identity"; identity: string | null }
  | { type: "fetch" }
  | {
      type: "success"
      body: InstalledResponse
      /** Account the request was fired for; required from the hook. */
      identity?: string | null
      /** Request counter at dispatch time; required from the hook. */
      seq?: number
    }
  | {
      type: "failure"
      error: string
      identity?: string | null
      seq?: number
    }

/** Normalize a server body into the state's data fields. */
export function parseInstalledBody(
  body: InstalledResponse,
): Pick<
  InstalledPluginsState,
  | "plugins"
  | "policy"
  | "autoUpdate"
  | "publicOrigin"
  | "configured"
  | "appearance"
  | "theme"
  | "dock"
  | "layout"
  | "fileDefaults"
> {
  return {
    plugins: Array.isArray(body.plugins) ? body.plugins : [],
    appearance: body.appearance,
    theme: body.theme,
    dock: body.dock,
    layout: body.layout,
    fileDefaults: body.fileDefaults,
    policy: body.policy === "auto" ? "auto" : "manual",
    autoUpdate: body.autoUpdate === "stable" ? "stable" : "off",
    publicOrigin:
      typeof body.publicOrigin === "string" ? body.publicOrigin : "",
    configured: Boolean(body.configured),
  }
}

/**
 * Pure state machine behind useInstalledPlugins. Identity switches clear the
 * previous user's data immediately — a private install list must never leak
 * across accounts, and a fetch fired before login must not be mistaken for
 * "this account has no plugins".
 *
 * Every success/failure can carry the identity and request counter it was
 * fired for. Results that no longer match the current identity (logout,
 * account switch, unmount/remount) or an older request (two refreshes of the
 * same identity resolving out of order) are dropped, never applied.
 */
export function pluginsReducer(
  state: InstalledPluginsState,
  action: PluginsAction,
): InstalledPluginsState {
  switch (action.type) {
    case "identity": {
      if (action.identity === null) {
        // Signed out: drop everything, back to the pre-login state.
        return { ...initialPluginsState }
      }
      if (state.identityKey === action.identity) return state
      return {
        ...initialPluginsState,
        status: "loading",
        identityKey: action.identity,
        // Keep the counter monotonic across identities: the hook pairs every
        // fetch with the value it read, so a reset here would break pairing.
        seq: state.seq,
      }
    }
    case "fetch": {
      if (state.status === "ready")
        return { ...state, seq: state.seq + 1, refreshing: true, error: "" }
      return { ...state, seq: state.seq + 1, status: "loading", error: "" }
    }
    case "success": {
      if (
        (action.identity !== undefined &&
          action.identity !== state.identityKey) ||
        (action.seq !== undefined && action.seq !== state.seq)
      ) {
        // Stale: signed out, switched accounts, or an older request landed
        // after a newer one. The current view must not change.
        return state
      }
      return {
        ...parseInstalledBody(action.body),
        status: "ready",
        refreshing: false,
        error: "",
        identityKey: state.identityKey,
        // Adopt the request's counter so the next fetch increments from the
        // answer that actually landed.
        seq: action.seq ?? state.seq,
      }
    }
    case "failure": {
      if (
        (action.identity !== undefined &&
          action.identity !== state.identityKey) ||
        (action.seq !== undefined && action.seq !== state.seq)
      ) {
        return state
      }
      return {
        // Keep the last good list; an error must not look like "no plugins".
        ...state,
        status: "error",
        refreshing: false,
        error: action.error,
        seq: action.seq ?? state.seq,
      }
    }
  }
}

/**
 * "No request has been sent yet" — deliberately a unique value so it can
 * never equal a valid identity, including the null identity of a signed-out
 * or not-yet-resolved session (the bug behind the permanent skeletons).
 */
const NOT_REQUESTED: unique symbol = Symbol("plugins-not-requested")

export function useInstalledPlugins(opts?: {
  /** True only with an authenticated session; gates the protected fetch. */
  active?: boolean
  /** Account id the data belongs to; switching it invalidates and reloads. */
  identity?: string | null
}): PluginsStore {
  const liveText = useDashboardTextRef()
  const active = opts?.active ?? true
  const identity = opts?.identity ?? null
  const [state, dispatch] = useReducer(pluginsReducer, undefined, () => ({
    ...initialPluginsState,
    // Start in the right phase before the first effect: with a session the
    // first fetch starts immediately; without one nothing is loaded yet.
    status: (active ? "loading" : "initial") as PluginsStatus,
    identityKey: active ? identity : null,
  }))
  // Tracks the last identity a fetch was (or is being) sent for. NOT_REQUESTED
  // means "never": it must not compare equal to any identity, so the first
  // mount always fires its request — even when the identity is still null.
  const requestedRef = useRef<string | null | typeof NOT_REQUESTED>(
    NOT_REQUESTED,
  )
  // Live view of the session, so a refresh() the UI calls can never fire an
  // authenticated request for a signed-out or stale account.
  const activeRef = useRef(active)
  const identityRef = useRef(identity)
  activeRef.current = active
  identityRef.current = identity
  // Mirrors state.seq: incremented exactly when a "fetch" is dispatched, read
  // into the matching success/failure so the reducer can reject stale landings.
  const seqRef = useRef(state.seq)

  const refreshChecked = useCallback(async (signal?: AbortSignal) => {
    // The refresh exposed to the UI respects authentication too: signed out,
    // there is no request at all (the identity effect resets on login).
    if (!activeRef.current) return false
    const forIdentity = identityRef.current
    const seq = ++seqRef.current
    dispatch({ type: "fetch" })
    try {
      const body = await api<InstalledResponse>("/api/plugins/installed", signal ? { signal, cache: "no-store" } : undefined)
      dispatch({ type: "success", body, identity: forIdentity, seq })
      return activeRef.current && identityRef.current === forIdentity && seqRef.current === seq
    } catch (caught) {
      dispatch({
        type: "failure",
        error:
          caught instanceof Error ? caught.message : liveText.current.tr("failed to load plugins"),
        identity: forIdentity,
        seq,
      })
      throw caught
    }
  }, [liveText])

  // Ordinary consumers display failures from the store. History restoration
  // needs an affirmative response for the current account and request.
  const refresh = useCallback(async () => {
    await refreshChecked().catch(() => false)
  }, [refreshChecked])

  useEffect(() => {
    dispatch({ type: "identity", identity: active ? identity : null })
  }, [active, identity])

  useEffect(() => {
    if (!active) {
      requestedRef.current = NOT_REQUESTED
      return
    }
    // One request per identity unless a refresh is asked for explicitly.
    if (requestedRef.current === identity) return
    requestedRef.current = identity
    void refresh()
  }, [active, identity, refresh])

  const { subscribe } = useEventStream(active)

  useEffect(
    () =>
      subscribe((event) => {
        if (event.type !== "plugins.changed") return
        if (!activeRef.current) return
        requestedRef.current = identityRef.current
        void refresh()
      }),
    [subscribe, refresh],
  )

  return { ...state, refresh, refreshChecked }
}

// ---- Shared per-identity source -------------------------------------------
// One instance for the whole shell: App fetches once with the session's
// identity and every consumer (Apps view, Settings → Plugins, Endpoints,
// chat composer surfaces) reads the same authenticated state. No private
// caches, so no account A data can survive into account B's view.

export type PluginsStore = InstalledPluginsState & {
  refresh: () => Promise<void>
  refreshChecked: (signal?: AbortSignal) => Promise<boolean>
}

export const PluginsContext = createContext<PluginsStore | null>(null)

/** App tabs and floating/modal surfaces must match the same live install. */
export function usePluginVoicePermission(identity: string, pluginId: string, installId?: string) {
  const store = useContext(PluginsContext)
  return !!(identity && pluginId && installId && store?.identityKey === identity &&
    store.status === "ready" && !store.error && store.plugins.some(plugin =>
      plugin.id === installId && plugin.pluginId === pluginId && plugin.enabled === true &&
      plugin.manifest.permissions?.voice === true))
}

export function usePluginUiControlPermission(
  identity: string,
  pluginId: string,
  installId?: string,
): { level: false | "read" | "act"; hasMessagesRead: boolean } {
  const store = useContext(PluginsContext)
  if (!identity || !pluginId || !installId || store?.identityKey !== identity || store.status !== "ready" || store.error) {
    return { level: false, hasMessagesRead: false }
  }
  const found = store.plugins.find(
    (plugin) =>
      plugin.id === installId &&
      plugin.pluginId === pluginId &&
      plugin.enabled === true,
  )
  const raw = found?.manifest.permissions?.uiControl
  const level = raw === "act" ? "act" : raw === "read" ? "read" : false
  return {
    level,
    hasMessagesRead: found?.manifest.permissions?.messages?.read === true,
  }
}

const EMPTY_VAULT_SLUGS: readonly string[] = []

/** Live declared permissions.vaultCreate slugs for an active installed plugin frame (#376). */
export function usePluginVaultCreateSlugs(
  identity: string,
  pluginId: string,
  installId?: string,
): readonly string[] {
  const store = useContext(PluginsContext)
  if (
    !identity ||
    !pluginId ||
    !installId ||
    store?.identityKey !== identity ||
    store.status !== "ready" ||
    store.error
  )
    return EMPTY_VAULT_SLUGS
  const found = store.plugins.find(
    (plugin) =>
      plugin.id === installId &&
      plugin.pluginId === pluginId &&
      plugin.enabled === true,
  )
  return found?.manifest.permissions?.vaultCreate ?? EMPTY_VAULT_SLUGS
}

export function PluginsProvider({
  active,
  identity,
  children,
}: {
  active: boolean
  identity: string | null
  children: ReactNode
}) {
  const store = useInstalledPlugins({ active, identity })
  return createElement(PluginsContext.Provider, { value: store }, children)
}

/** Read the shell's shared plugin list, or null when mounted outside <PluginsProvider>. */
export function usePluginsOptional(): PluginsStore | null {
  return useContext(PluginsContext)
}

/** Read the shell's shared plugin list. Must sit under PluginsProvider. */
export function usePlugins(): PluginsStore {
  const store = useContext(PluginsContext)
  if (!store)
    throw new Error("usePlugins must be used inside <PluginsProvider>")
  return store
}

export function resolveSpecField(
  value: string | undefined,
  data: Record<string, unknown>,
): string {
  if (value === undefined) return ""
  if (!value.startsWith("$.")) return value
  let current: unknown = data
  for (const segment of value.slice(2).split(".")) {
    if (!current || typeof current !== "object") return ""
    current = (current as Record<string, unknown>)[segment]
  }
  return current === undefined || current === null ? "" : String(current)
}

export function resolveRows(
  rows: string | string[] | string[][] | undefined,
  data: Record<string, unknown>,
): string[][] {
  if (typeof rows === "string") {
    if (!rows.startsWith("$.")) return []
    let current: unknown = data
    for (const segment of rows.slice(2).split(".")) {
      if (!current || typeof current !== "object") return []
      current = (current as Record<string, unknown>)[segment]
    }
    if (!Array.isArray(current)) return []
    return current.map((row) =>
      Array.isArray(row) ? row.map((cell) => String(cell)) : [String(row)],
    )
  }
  if (Array.isArray(rows)) {
    return rows.map((row) =>
      Array.isArray(row) ? row.map((cell) => String(cell)) : [String(row)],
    )
  }
  return []
}

export function PluginCardView({
  card,
  data,
}: {
  card: PluginCardSpec
  data: Record<string, unknown>
}) {
  const { tr } = useDashboardText()
  const kind = card.kind
  if (kind === "markdown") {
    return (
      <Typography variant="body2" sx={{ whiteSpace: "pre-wrap" }}>
        {resolveSpecField(card.text, data)}
      </Typography>
    )
  }
  if (kind === "stat") {
    const value = resolveSpecField(card.value, data)
    return (
      <Paper variant="outlined" sx={{ p: 1.5, height: "100%" }}>
        <Typography variant="caption" color="textSecondary">
          {resolveSpecField(card.label, data)}
        </Typography>
        {value ? (
          <Typography variant="h6">{value}</Typography>
        ) : (
          <Typography variant="h6" color="textSecondary">
            {resolveSpecField(card.emptyText, data) || "—"}
          </Typography>
        )}
        {card.hint ? (
          <Typography variant="caption" color="textSecondary">
            {resolveSpecField(card.hint, data)}
          </Typography>
        ) : null}
      </Paper>
    )
  }
  if (kind === "table") {
    const rows = resolveRows(card.rows, data)
    if (rows.length === 0) {
      return (
        <Typography variant="body2" color="textSecondary">
          {resolveSpecField(card.emptyText, data) || tr("No data yet")}
        </Typography>
      )
    }
    return (
      <Box sx={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              {(card.columns ?? []).map((column) => (
                <th
                  key={column}
                  style={{ textAlign: "left", padding: "4px 8px" }}
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows
              .map((row, index) => ({
                id: `row-${index}`,
                cells: row.map((cell, cellIndex) => ({
                  id: `cell-${cellIndex}`,
                  cell,
                })),
              }))
              .map((row) => (
                <tr key={row.id}>
                  {row.cells.map((entry) => (
                    <td key={entry.id} style={{ padding: "4px 8px" }}>
                      {entry.cell}
                    </td>
                  ))}
                </tr>
              ))}
          </tbody>
        </table>
      </Box>
    )
  }
  if (kind === "list") {
    const items = resolveRows(
      Array.isArray(card.items) ? card.items.map(String) : card.items,
      data,
    ).flat()
    if (items.length === 0) {
      return (
        <Typography variant="body2" color="textSecondary">
          {resolveSpecField(card.emptyText, data) || tr("No data yet")}
        </Typography>
      )
    }
    return (
      <ul style={{ margin: "4px 0", paddingLeft: 20 }}>
        {items
          .map((item, index) => ({ id: `item-${index}`, item }))
          .map((entry) => (
            <li key={entry.id}>
              <Typography variant="body2">{entry.item}</Typography>
            </li>
          ))}
      </ul>
    )
  }
  if (kind === "link") {
    const url = resolveSpecField(card.url, data)
    if (!/^https?:\/\//.test(url)) return null
    return (
      <a href={url} target="_blank" rel="noreferrer">
        {resolveSpecField(card.label, data) || url}
      </a>
    )
  }
  if (kind === "iframe") {
    const url = resolveSpecField(card.url, data)
    if (!/^https?:\/\//.test(url)) return null
    return (
      <iframe
        title={card.label || url}
        src={url}
        sandbox="allow-scripts allow-forms allow-popups"
        style={{
          width: "100%",
          border: "1px solid",
          borderColor: "divider",
          borderRadius: 8,
          height: card.height ?? 320,
        }}
      />
    )
  }
  return null
}

export function PluginCards({
  spec,
  data,
}: {
  spec: PluginCardSpec[]
  data: Record<string, unknown>
}) {
  return (
    <Stack spacing={1}>
      {cardBlocks(spec)
        .map((block, index) => ({ id: `block-${index}`, block }))
        .map((entry) =>
          entry.block.type === "stats" ? (
            <Box
              key={entry.id}
              sx={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
                gap: 1,
              }}
            >
              {entry.block.cards
                .map((card, cardIndex) => ({
                  id: `${entry.id}-card-${cardIndex}`,
                  card,
                }))
                .map((cell) => (
                  <Box
                    key={cell.id}
                    sx={{
                      minWidth: 0,
                      gridColumn:
                        cardSpan(cell.card) > 1
                          ? `span ${cardSpan(cell.card)}`
                          : undefined,
                    }}
                  >
                    <PluginCardView card={cell.card} data={data} />
                  </Box>
                ))}
            </Box>
          ) : (
            <PluginCardView
              key={entry.id}
              card={entry.block.card}
              data={data}
            />
          ),
        )}
    </Stack>
  )
}

export function PluginBadges({ permissions }: { permissions: string[] }) {
  return (
    <Stack direction="row" spacing={0.5} sx={{ flexWrap: "wrap", rowGap: 0.5 }}>
      {permissions.map((permission) => (
        <Chip
          key={permission}
          label={permission}
          size="small"
          variant="outlined"
        />
      ))}
    </Stack>
  )
}
