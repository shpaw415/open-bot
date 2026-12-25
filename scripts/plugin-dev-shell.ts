import type { ShellTheme } from "../packages/plugin-kit/src/shell"
import { resolveTheme, type ResolvedTheme } from "../packages/plugin-kit/src/theme"
import { dashboardCapabilities, dashboardParserScript, type DashboardActionName, type DashboardRequest } from "../packages/plugin-kit/src/dashboard-actions"

export type AuthMode = "owner" | "public" | "expired"

export type DevPermissions = {
  storage: "allow" | "deny"
  database: "allow" | "deny"
  agent: "deny" | "sent" | "queued"
  modal: "allow" | "deny"
  floating: "allow" | "deny"
  vault: "allow" | "deny"
  resources: "allow" | "cancel" | "deny"
  media: "deny" | "allow"
  presence: "allow" | "deny"
}

export type DevRouteOption = {
  label: string
  path: string
  actionId: string
}

export type DevSimState = {
  path: string
  actionId: string
  authMode: AuthMode
  language: "en" | "fr"
  thread: string
  theme: "light" | "dark"
  palette: string
  viewport: string
  stageOnly: boolean
  permissions: DevPermissions
}

export type Options = {
  dashboardActions?: DashboardActionName[]
  providerAccounts?: ("read" | "switch")[]
  pluginId: string
  actionId: string
  hasDatabase: boolean
  frozen: boolean
  framePrefix?: string
  routes?: DevRouteOption[]
  themes?: ShellTheme[]
  initialState?: Partial<DevSimState>
  eventsUrl?: string
  bridgeEventUrl?: string
  controlUrl?: string
  tabContextId?: string
}

const DEFAULT_PERMISSIONS: DevPermissions = {
  storage: "allow",
  database: "allow",
  agent: "deny",
  modal: "allow",
  floating: "allow",
  vault: "allow",
  resources: "cancel",
  media: "deny",
  presence: "allow",
}

export function defaultSimState(opts: {
  actionId?: string
  path?: string
}): DevSimState {
  return {
    path: opts.path ?? "/",
    actionId: opts.actionId ?? "",
    authMode: "owner",
    language: "en",
    thread: "dev-a",
    theme: "light",
    palette: "",
    viewport: "100%",
    stageOnly: false,
    permissions: { ...DEFAULT_PERMISSIONS },
  }
}

// Serialized into the page. Keep all runtime dependencies inside this function.
function host(cfg: {
  dashboardActions: DashboardActionName[]
  dashboardMethods: string[]
  providerAccounts: ("read" | "switch")[]
  pluginId: string
  actionId: string
  hasDatabase: boolean
  frozen: boolean
  framePrefix: string
  routes: DevRouteOption[]
  state: DevSimState
  palettes: { id: string; light: ResolvedTheme; dark: ResolvedTheme }[]
  eventsUrl: string
  bridgeEventUrl: string
  controlUrl: string
  tabContextId: string
}, parseDashboard: (value: unknown) => DashboardRequest | null) {
  const {
    pluginId,
    hasDatabase,
    frozen,
    framePrefix,
    eventsUrl,
    bridgeEventUrl,
    controlUrl,
    tabContextId,
  } = cfg
  const state = cfg.state
  // A theme update carries the simulator's shared state. Keep this tab's
  // explicit stage URL so the preview doesn't resize and lose its scroll.
  const stage = new URLSearchParams(window.location?.search).get("stage")
  const el = (id: string) => document.getElementById(id)
  const select = (id: string) => el(id) as HTMLSelectElement | null
  const thread = select("thread")!
  const theme = select("theme")!
  const palette = select("palette")!
  const viewport = select("viewport")!
  const agent = select("agent")!
  const dashboardMode = select("dashboardMode")
  const operations = new Map<string, string>()
  let serial = 0
  if (dashboardMode) dashboardMode.onchange = () => operations.clear()
  const storageSel = select("storage")!
  const dbSel = select("database")!
  const authSel = select("authMode")
  const langSel = select("language")
  const routeSel = select("route")
  const modalSel = select("modal")
  const vaultSel = select("vault")
  const resSel = select("resources")
  const events = el("events")!
  let frame = document.querySelector("iframe")!
  let suspended = false
  let seq = 0
  let currentPath = state.path || "/"
  let currentActionId = state.actionId ?? cfg.actionId ?? ""
  const suppressedEventIds = new Set<string>()
  let eventNonce = 0
  const checkpoints = new Map<string, unknown>()
  const modalPayloads = new Map<string, unknown>()

  const THREAD_META: Record<
    string,
    {
      title: string
      persona: string | null
      folder: { id: string; name: string }
      project: { slug: string; id: string; name: string; inherited: boolean }
    }
  > = {
    "dev-a": {
      title: "Launch plan",
      persona: "assistant",
      folder: { id: "fld-launch", name: "Launch" },
      project: {
        slug: "launch-app",
        id: "prj-launch",
        name: "Launch App",
        inherited: false,
      },
    },
    "dev-b": {
      title: "Design review",
      persona: "designer",
      folder: { id: "fld-design", name: "Design" },
      project: {
        slug: "design-kit",
        id: "prj-design",
        name: "Design Kit",
        inherited: true,
      },
    },
  }

  function applyStateToControls(next: DevSimState) {
    if (thread.value !== next.thread || authSel?.value !== next.authMode) operations.clear()
    currentPath = next.path || "/"
    currentActionId = next.actionId ?? ""
    Object.assign(state.permissions, next.permissions)
    if (thread && thread.value !== next.thread) thread.value = next.thread
    if (theme && theme.value !== next.theme) theme.value = next.theme
    palette.value = next.palette ?? ""
    if (viewport && viewport.value !== next.viewport) viewport.value = next.viewport
    if (authSel && authSel.value !== next.authMode) authSel.value = next.authMode
    if (langSel && langSel.value !== next.language) langSel.value = next.language
    if (agent && agent.value !== next.permissions.agent) agent.value = next.permissions.agent
    if (storageSel && storageSel.value !== next.permissions.storage)
      storageSel.value = next.permissions.storage
    if (dbSel && dbSel.value !== next.permissions.database)
      dbSel.value = next.permissions.database
    if (modalSel && modalSel.value !== next.permissions.modal)
      modalSel.value = next.permissions.modal
    if (vaultSel && vaultSel.value !== next.permissions.vault)
      vaultSel.value = next.permissions.vault
    if (resSel && resSel.value !== next.permissions.resources)
      resSel.value = next.permissions.resources
    if (routeSel) {
      const targetKey = currentPath + "|" + currentActionId
      if (routeSel.value !== targetKey) routeSel.value = targetKey
    }
    const stageOnly = stage === null ? next.stageOnly : stage === "1"
    if (document.body) {
      if (stageOnly) document.body.dataset.stage = "1"
      else delete document.body.dataset.stage
    }
    if (frame.style) {
      frame.style.width = stageOnly ? "100%" : next.viewport || "100%"
    }
    const idEl = el("identity")
    if (idEl) idEl.textContent = [pluginId, currentActionId].filter(Boolean).join(" / ")
  }

  applyStateToControls(state)

  function inspect(label: string, data: unknown) {
    const row = document.createElement("details")
    const title = document.createElement("summary")
    const body = document.createElement("pre")
    title.textContent = new Date().toISOString().slice(11, 19) + "  " + label.slice(0, 80)
    try {
      let budget = 300
      const text = JSON.stringify(
        data,
        (_, v) => {
          if (--budget < 0) throw new Error("large event")
          return typeof v === "string" && v.length > 1024 ? v.slice(0, 1024) + "…" : v
        },
        2,
      )
      body.textContent = text.length > 4096 ? text.slice(0, 4096) + "…" : text
    } catch {
      body.textContent = "Preview unavailable: large or non-JSON event."
    }
    row.append(title, body)
    events.prepend(row)
    if (events.childElementCount > 100) events.lastElementChild!.remove()
  }

  const local: RequestInit = {
    credentials: "omit",
    redirect: "error",
    mode: "same-origin",
    cache: "no-store",
  }

  function reportBridgeEvent(
    dir: "in" | "out",
    type: string,
    ok?: boolean,
    code?: string,
  ) {
    if (!bridgeEventUrl) return
    void fetch(bridgeEventUrl, {
      ...local,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir, type, ok, code }),
    }).catch(() => {})
  }

  function send(label: string, data: object) {
    const envelope = { source: "open-bot-shell", ...data }
    frame.contentWindow?.postMessage(envelope, "*")
    inspect("→ " + label, envelope)
  }

  function currentThread() {
    const option = thread.selectedOptions?.[0]
    if (!thread.value) return null
    const meta = THREAD_META[thread.value]
    if (meta) {
      return {
        id: thread.value,
        title: option?.text || meta.title,
        persona: option?.dataset?.persona || meta.persona,
        folder: meta.folder,
        project: meta.project,
      }
    }
    return {
      id: thread.value,
      title: option?.text || thread.value,
      persona: option?.dataset?.persona || null,
    }
  }

  function context() {
    send("ob-context", {
      type: "ob-context",
      context: {
        plugin: { id: pluginId || null },
        action: { id: currentActionId || null },
        thread: currentThread(),
      },
    })
  }

  function colors() {
    const mode = theme.value === "dark" ? "dark" : "light"
    const selected = cfg.palettes.find(item => item.id === palette.value)
    const tokens = (selected ?? cfg.palettes[0]!)[mode]
    send("ob-theme", { type: "ob-theme", mode, tokens })
  }

  function visibility() {
    const visible = !suspended && !document.hidden
    send("ob-window", {
      type: "ob-window",
      state: { visible, active: visible, split: !!currentActionId },
    })
  }

  function perm(name: keyof DevPermissions): string {
    if (name === "storage") return storageSel.value
    if (name === "database") return dbSel.value
    if (name === "agent") return agent.value
    if (name === "modal") return modalSel?.value ?? state.permissions.modal
    if (name === "vault") return vaultSel?.value ?? state.permissions.vault
    if (name === "resources") return resSel?.value ?? state.permissions.resources
    return state.permissions[name]
  }

  function capabilities() {
    const names = [
      "pane",
      "pane.navigate",
      "pane.setWidth",
      "pane.close",
      "window",
      "window.open",
      "window.focus",
      "window.maximize",
      "window.close",
      "window.save",
      "window.restore",
      "window.status",
      "apps",
      "apps.list",
      "apps.open",
      "apps.embed",
      "apps.render",
    ]
    if (authSel?.value === "owner") names.push(...cfg.dashboardMethods)
    if (perm("storage") === "allow") {
      names.push(
        "storage",
        "storage.get",
        "storage.set",
        "storage.remove",
        "storage.keys",
      )
    }
    if (thread.value && perm("agent") !== "deny") {
      names.push("agent", "agent.request")
    }
    if (perm("modal") === "allow") {
      names.push(
        "modal",
        "modal.open",
        "modal.getData",
        "modal.submit",
        "modal.close",
      )
    }
    if (perm("floating") === "allow") {
      names.push(
        "floating",
        "floating.expand",
        "floating.collapse",
        "floating.resize",
        "floating.hide",
        "floating.onExpand",
        "floating.onCollapse",
        "floating.onVisibilityChange",
        "fab",
        "fab.update",
        "fab.hide",
        "fab.show",
        "fab.reset",
      )
    }
    if (perm("presence") === "allow") {
      names.push("presence", "user", "user.presence")
    }
    if (perm("vault") === "allow") {
      names.push("vault", "vault.request")
    }
    if (perm("resources") !== "deny") {
      names.push(
        "resources",
        "resources.pickFile",
        "resources.pickFolder",
        "resources.share",
      )
    }
    send("ob-capabilities", { type: "ob-capabilities", capabilities: names })
  }

  const NO_PEER_APP =
    "The local simulator has no peer app; open a second app in a split view in the installed dashboard"

  const fail = (code: string, message: string) => ({
    ok: false as const,
    error: { code, message },
  })

  async function post(path: "./db" | "./storage", payload: unknown) {
    try {
      const response = await fetch(path, {
        ...local,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
      })
      const result = (await response.json()) as {
        ok: boolean
        value?: unknown
        error?: { code: string; message: string } | string
      }
      if (response.ok && result.ok === true) return { ok: true as const, value: result.value }
      if (typeof result.error === "string") return fail("unavailable", result.error)
      if (result.error?.code)
        return fail(result.error.code, result.error.message || result.error.code)
    } catch {
      /* A failed write must not be replayed. */
    }
    return fail("unavailable", "No valid response from " + path)
  }

  function handleSurface(message: Record<string, unknown>) {
    const op = String(message.op ?? "")
    const opts = (message.opts ?? {}) as Record<string, unknown>
    switch (op) {
      case "open": {
        if (perm("modal") !== "allow")
          return fail("permission_denied", "Modals disabled")
        const id = String(opts.id ?? "")
        modalPayloads.set(id, opts.data ?? null)
        return { ok: true as const, value: { status: "submitted", data: opts.data ?? null } }
      }
      case "getData": {
        if (perm("modal") !== "allow")
          return fail("permission_denied", "Modals disabled")
        const first = modalPayloads.values().next()
        return { ok: true as const, value: first.done ? null : first.value }
      }
      case "submit":
      case "close": {
        if (perm("modal") !== "allow")
          return fail("permission_denied", "Modals disabled")
        return { ok: true as const, value: { ok: true } }
      }
      case "expand":
      case "collapse":
      case "hide":
      case "resize":
      case "update": {
        if (perm("floating") !== "allow")
          return fail("permission_denied", "Floating surface disabled")
        return { ok: true as const, value: { ok: true } }
      }
      case "presence": {
        if (perm("presence") !== "allow")
          return fail("permission_denied", "Presence disabled")
        return {
          ok: true as const,
          value: { online: true, active: !suspended },
        }
      }
      default:
        return fail("unavailable", "Unsupported surface op: " + op)
    }
  }

  async function handle(message: Record<string, unknown>) {
    switch (message.type) {
      case "dashboard-action": {
        const req = parseDashboard(message.request)
        if (!req) return fail("invalid_request", "Invalid dashboard action")
        if (suspended || authSel?.value !== "owner" || !cfg.dashboardActions.includes(req.action))
          return fail("unsupported", "Dashboard action unavailable")
        if (dashboardMode?.value !== "allow") return fail("denied", "Simulated refusal")
        if (req.action.startsWith("chat.") && !thread.value)
          return fail("stale_context", "Select a simulated conversation")
        if (req.action === "chat.autoRead" && !req.enabled) {
          if (!operations.delete(req.action)) return fail("stale_context", "No simulated auto-read lease")
        } else if (req.op) {
          if (operations.get(req.action) !== req.handle) return fail("stale_context", "Unknown operation")
          operations.delete(req.action)
          if (req.action === "chat.dictate" && req.op === "stop")
            return { ok: true as const, value: { status: "accepted" } }
        } else if (req.action === "chat.dictate" || req.action === "chat.readMessage" || req.action === "chat.autoRead") {
          if (operations.has(req.action)) return fail("busy", "End the previous simulated operation")
          const handle = "mock-" + ++serial
          operations.set(req.action, handle)
          return { ok: true as const, value: { status: "accepted", handle } }
        }
        return { ok: true as const, value: { status: "completed" } }
      }
      case "ob-accounts-request": {
        const req = message.request as Record<string, unknown> | undefined
        if (!req || typeof req !== "object")
          return fail("invalid_request", "Invalid accounts request")
        if (suspended || authSel?.value !== "owner")
          return fail("unsupported", "Accounts unavailable")
        if (req.op === "list") {
          if (!cfg.providerAccounts.includes("read"))
            return fail("unsupported", "providerAccounts.read not declared")
          const mockAccounts = [
            {
              accountId: "11111111-1111-4111-8111-111111111111",
              label: "Work Codex",
              provider: "codex",
              active: true,
              weeklyRemainingPct: 12,
              shortWindowRemainingPct: 45,
              resetAt: Date.now() + 36 * 3600_000,
              weeklyResetAt: Date.now() + 36 * 3600_000,
              shortWindowResetAt: Date.now() + 2 * 3600_000,
              status: "warning",
              observedAt: Date.now() - 60_000,
              stale: false,
            },
            {
              accountId: "22222222-2222-4222-8222-222222222222",
              label: "Personal Codex",
              provider: "codex",
              active: false,
              weeklyRemainingPct: 96,
              shortWindowRemainingPct: 100,
              resetAt: Date.now() + 6 * 86400_000,
              weeklyResetAt: Date.now() + 6 * 86400_000,
              shortWindowResetAt: null,
              status: "ok",
              observedAt: Date.now() - 120_000,
              stale: false,
            },
          ]
          const filtered =
            typeof req.provider === "string"
              ? mockAccounts.filter((a) => a.provider === req.provider)
              : mockAccounts
          return { ok: true as const, value: { accounts: filtered } }
        }
        if (req.op === "switch") {
          if (!cfg.providerAccounts.includes("switch"))
            return fail("unsupported", "providerAccounts.switch not declared")
          const accMode = document.getElementById("accountsMode") as HTMLSelectElement | null
          if (accMode?.value !== "allow")
            return {
              ok: true as const,
              value: {
                status: "denied",
                provider: String(req.provider || ""),
                accountId: String(req.accountId || ""),
              },
            }
          return {
            ok: true as const,
            value: {
              status: "completed",
              provider: String(req.provider || ""),
              accountId: String(req.accountId || ""),
            },
          }
        }
        return fail("invalid_request", "Unsupported accounts op")
      }
      case "agent-request":
        if (perm("agent") === "deny")
          return fail("permission_denied", "Agent requests disabled")
        if (!thread.value || message.thread !== thread.value)
          return fail("thread_changed", "Select the current thread")
        if (typeof message.text !== "string" || !message.text.trim())
          return fail("invalid_request", "Missing text")
        return { ok: true as const, value: { status: perm("agent") } }
      case "storage-get":
      case "storage-set":
      case "storage-remove":
      case "storage-keys":
        if (perm("storage") !== "allow")
          return fail("permission_denied", "Storage disabled")
        return post("./storage", { message, thread: thread.value || null })
      case "db-status":
      case "db-query":
      case "db-write":
      case "db-sync":
        if (!hasDatabase) return fail("unavailable", "No database declared")
        if (perm("database") !== "allow")
          return fail("permission_denied", "Database disabled")
        return post("./db", message)
      case "pane-width": {
        const width = message.width
        if (typeof width !== "number" || !(width >= 0.25 && width <= 0.75))
          return fail("invalid_width", "Expected 0.25–0.75")
        viewport.value = "pane"
        if (frame.style) frame.style.width = width * 100 + "%"
        return { ok: true as const }
      }
      case "pane-navigate": {
        const raw = String(message.path ?? "/")
        const cleanRaw = raw.startsWith("/") ? raw : "/" + raw
        const rawPathPart = cleanRaw.split(/[?#]/, 1)[0] ?? ""
        let decoded = rawPathPart
        let valid = !cleanRaw.startsWith("//")
        for (let pass = 0; valid && pass < 4; pass++) {
          if (!decoded.includes("%")) break
          try {
            const next = decodeURIComponent(decoded)
            if (next === decoded) break
            decoded = next
          } catch {
            valid = false
          }
        }
        if (
          !valid ||
          !decoded.startsWith("/") ||
          decoded.startsWith("//") ||
          decoded.includes("..") ||
          decoded.includes("\\") ||
          /[\u0000-\u001f\u007f]/.test(decoded) ||
          /[\u0000-\u001f\u007f]/.test(cleanRaw)
        ) {
          return fail("invalid_request", "Invalid path")
        }
        currentPath = cleanRaw
        pushControl({ path: currentPath }, true)
        queueMicrotask(reload)
        return { ok: true as const }
      }
      // The simulator hosts one app and has no peers, so it neither
      // advertises nor implements the intent capabilities (apps.request,
      // apps.handle, apps.listIntents, apps.intents.v2).
      case "apps-list-intents":
      case "apps-request": {
        return fail("apps_unavailable", NO_PEER_APP)
      }
      case "apps-list": {
        const filter =
          message.filter && typeof message.filter === "object" && !Array.isArray(message.filter)
            ? (message.filter as Record<string, unknown>)
            : {}
        const filterPlugin =
          typeof filter.pluginId === "string" ? filter.pluginId.trim() : ""
        const filterExt =
          typeof filter.extension === "string"
            ? filter.extension.trim().toLowerCase()
            : typeof filter.format === "string"
              ? filter.format.trim().toLowerCase()
              : ""
        const items = cfg.routes
          .filter((route) => !route.actionId)
          .map((route, i) => ({
            pluginId,
            pluginName: pluginId,
            tabId: i === 0 ? "main" : `tab-${i}`,
            app: `${pluginId}:${i === 0 ? "main" : `tab-${i}`}`,
            title: route.label,
            path: route.path,
            extensions: [] as string[],
          }))
          .filter((item) => (!filterPlugin || item.pluginId === filterPlugin) && !filterExt)
        return { ok: true as const, value: items }
      }
      case "apps-verify-files": {
        const checkFilepaths = (node: unknown): boolean => {
          if (typeof node === "string") {
            if (!node.startsWith("filepath:")) return true
            const raw = node.slice("filepath:".length)
            return raw.startsWith("/") && !raw.includes("..") && !raw.includes("\0")
          }
          if (!node || typeof node !== "object") return true
          if (Array.isArray(node)) return node.every(checkFilepaths)
          return Object.values(node as Record<string, unknown>).every(checkFilepaths)
        }
        if (!checkFilepaths(message.params)) {
          return fail("file_not_found", "the file does not exists")
        }
        return { ok: true as const, value: true }
      }
      case "apps-open": {
        let path = currentPath
        if (message.path !== undefined && message.path !== null) {
          if (
            typeof message.path !== "string" ||
            !message.path.startsWith("/") ||
            message.path.startsWith("//") ||
            message.path.includes("..") ||
            message.path.includes("\\")
          ) {
            return fail("invalid_request", "Invalid path")
          }
          path = message.path
        }
        let params: Record<string, unknown> | null = null
        if (message.params !== undefined && message.params !== null) {
          if (
            typeof message.params !== "object" ||
            Array.isArray(message.params) ||
            new TextEncoder().encode(JSON.stringify(message.params)).length > 4096
          ) {
            return fail("invalid_request", "Invalid params")
          }
          params = message.params as Record<string, unknown>
        }
        const appStr =
          typeof message.app === "string" && message.app.includes(":")
            ? message.app
            : `${typeof message.pluginId === "string" ? message.pluginId : pluginId}:${typeof message.tab === "string" ? message.tab : "main"}`
        const [resolvedPlugin, resolvedTab] = appStr.split(":")
        return {
          ok: true as const,
          value: {
            status: "opened" as const,
            app: appStr,
            pluginId: resolvedPlugin || pluginId,
            tabId: resolvedTab || "main",
            title: resolvedPlugin || pluginId,
            path,
            params,
          },
        }
      }
      case "apps-embed": {
        let path = currentPath
        if (message.path !== undefined && message.path !== null) {
          if (
            typeof message.path !== "string" ||
            !message.path.startsWith("/") ||
            message.path.startsWith("//") ||
            message.path.includes("..") ||
            message.path.includes("\\")
          ) {
            return fail("invalid_request", "Invalid path")
          }
          path = message.path
        }
        let params: Record<string, unknown> | null = null
        if (message.params !== undefined && message.params !== null) {
          if (
            typeof message.params !== "object" ||
            Array.isArray(message.params) ||
            new TextEncoder().encode(JSON.stringify(message.params)).length > 4096
          ) {
            return fail("invalid_request", "Invalid params")
          }
          params = message.params as Record<string, unknown>
        }
        const appStr =
          typeof message.app === "string" && message.app.includes(":")
            ? message.app
            : `${typeof message.pluginId === "string" ? message.pluginId : pluginId}:${typeof message.tab === "string" ? message.tab : "main"}`
        const [resolvedPlugin, resolvedTab] = appStr.split(":")
        const url = new URL(
          framePrefix.replace(/\/+$/, "") + (path.startsWith("/") ? path : "/" + path),
          window.location.origin,
        )
        url.searchParams.set("lang", langSel?.value || state.language || "en")
        url.searchParams.set("obplugin", resolvedPlugin || pluginId)
        url.searchParams.set("obembed", "1")
        url.searchParams.set("obtheme", theme.value === "dark" ? "dark" : "light")
        if (params) url.searchParams.set("obparams", JSON.stringify(params))
        return {
          ok: true as const,
          value: {
            status: "embedded" as const,
            url: url.toString(),
            sandbox: "allow-scripts allow-forms allow-popups",
            referrerPolicy: "no-referrer",
            app: appStr,
            pluginId: resolvedPlugin || pluginId,
            tabId: resolvedTab || "main",
            title: resolvedPlugin || pluginId,
            path,
            params,
            expiresAt: Date.now() + 60_000,
          },
        }
      }
      case "pane-open":
      case "pane-focus":
      case "pane-maximize":
      case "pane-close":
      case "pane-status":
        return { ok: true as const }
      case "pane-save": {
        const key = (thread.value || "default") + ":" + currentPath
        const raw = message.value
        if (raw === null) {
          checkpoints.delete(key)
          return { ok: true as const }
        }
        const serialized = JSON.stringify(raw)
        if (serialized && serialized.length > 16384)
          return fail("invalid_request", "Checkpoint exceeds 16384 chars")
        checkpoints.set(key, raw)
        return { ok: true as const }
      }
      case "pane-restore": {
        const key = (thread.value || "default") + ":" + currentPath
        return { ok: true as const, value: checkpoints.get(key) ?? null }
      }
      case "ob-surface":
        return handleSurface(message)
      case "vault-request": {
        if (perm("vault") !== "allow")
          return fail("permission_denied", "Vault requests disabled")
        const spec = (message.spec ?? {}) as Record<string, unknown>
        const binding = (spec.binding ?? {}) as Record<string, unknown>
        return {
          ok: true as const,
          value: {
            ok: true,
            slug: String(spec.slug ?? pluginId),
            mode: String(spec.mode ?? "append-binding"),
            bindingId: String(binding.id ?? "sim-binding"),
            bindingCount: 1,
            destination: String(spec.destination ?? ""),
            permissions: Array.isArray(spec.permissions) ? spec.permissions : [],
            savedAt: new Date().toISOString(),
          },
        }
      }
      case "resource-pickFile":
      case "resource-pickFolder":
      case "resource-share": {
        const mode = perm("resources")
        if (mode === "deny")
          return fail("permission_denied", "Resources disabled")
        if (mode === "cancel")
          return { ok: true as const, value: null }
        if (message.type === "resource-pickFolder")
          return { ok: true as const, value: { path: "/home/agent/workspace" } }
        return {
          ok: true as const,
          value: {
            name: "sample.txt",
            mime: "text/plain",
            bytes: new Uint8Array([115, 97, 109, 112, 108, 101]).buffer,
          },
        }
      }
      default:
        return fail("unavailable", "Unsupported in the local simulator")
    }
  }

  window.addEventListener("message", async (event) => {
    const message = event.data
    if (
      !event.source ||
      event.source !== frame.contentWindow ||
      message?.source !== "open-bot-frame"
    )
      return
    const { type, id } = message
    if (typeof type !== "string") return
    inspect("← " + type, type === "dashboard-action" ? { type } : message)
    if (type === "ob-ready") {
      const stateEl = el("state")
      if (stateEl) stateEl.textContent = suspended ? "Suspended" : "Connected"
      reportBridgeEvent("in", "ob-ready", true)
      context()
      colors()
      visibility()
      capabilities()
      return
    }
    if (type.startsWith("ob-tour-")) {
      reportBridgeEvent("in", type, true)
      return
    }
    if (type === "media-request" && typeof id === "string") {
      reportBridgeEvent("in", type, false, "simulated_denied")
      send("media-denied", {
        type: "media-denied",
        id,
        error: "Simulated media denial in local dev shell",
      })
      return
    }
    if (type === "midi-request" && typeof id === "string") {
      reportBridgeEvent("in", type, false, "simulated_denied")
      send("midi-denied", {
        type: "midi-denied",
        id,
        error: "Simulated MIDI denial in local dev shell",
      })
      return
    }
    if (type === "geo-request" && typeof id === "string") {
      const allow = perm("media") === "allow"
      reportBridgeEvent("in", type, allow, allow ? undefined : "permission_denied")
      send("geo-response", {
        type: "geo-response",
        id,
        ...(allow
          ? {
              pos: {
                coords: { latitude: 45.5017, longitude: -73.5673, accuracy: 25 },
                timestamp: Date.now(),
              },
            }
          : { err: { code: 1, message: "Simulated location denial" } }),
      })
      return
    }
    if (type === "clip-write" && typeof id === "string") {
      const allow = perm("media") === "allow"
      reportBridgeEvent("in", type, allow, allow ? undefined : "permission_denied")
      send("clip-result", {
        type: "clip-result",
        id,
        ...(allow ? {} : { err: "Simulated clipboard denial" }),
      })
      return
    }
    if (typeof id !== "string") {
      reportBridgeEvent("in", type, true)
      return
    }
    const result = await handle(message)
    if (event.source !== frame.contentWindow) return
    const code = result.ok ? undefined : result.error?.code
    reportBridgeEvent("out", type, result.ok, code)
    if ((type === "dashboard-action" || type === "ob-accounts-request") && event.ports?.length === 1) {
      event.ports[0].postMessage({source: "open-bot-shell", id, ...result})
      event.ports[0].close()
    } else send(type + (result.ok ? " · OK" : " · Error"), { id, ...result })
    if (type === "db-write" && result.ok)
      send("db-changed", { type: "db-changed", seq: ++seq })
  })

  function frameUrlForCurrent(): string {
    const active = currentThread()
    const baseEntries: [string, string][] = [
      ["obplugin", pluginId],
      ["obaction", currentActionId],
      ["obthread", active?.id || ""],
      ["obtitle", active?.title || ""],
      ["obpersona", active?.persona || ""],
    ]
    if (langSel?.value) baseEntries.push(["lang", langSel.value])
    if (tabContextId) baseEntries.push(["obtab", tabContextId])
    if (active && "folder" in active && active.folder) {
      baseEntries.push(["obfolderid", active.folder.id])
      baseEntries.push(["obfolder", active.folder.name])
    }
    if (active && "project" in active && active.project) {
      baseEntries.push(["obproject", active.project.slug])
      baseEntries.push(["obprojectid", active.project.id])
      baseEntries.push(["obprojectname", active.project.name])
      baseEntries.push(["obprojectinherited", active.project.inherited ? "1" : "0"])
    }
    if (framePrefix.startsWith("/")) {
      const rel = currentPath.replace(/^\/+/, "")
      const built = new URL(framePrefix + rel, "http://frame.local")
      for (const [k, v] of baseEntries) built.searchParams.set(k, v)
      return built.pathname + built.search + built.hash
    }
    const params = new URLSearchParams(baseEntries)
    return framePrefix + "?" + params
  }

  function reload() {
    operations.clear()
    // Give each build a fresh WindowProxy so late replies cannot cross reloads.
    const next = frame.cloneNode(false) as HTMLIFrameElement
    next.src = frameUrlForCurrent()
    frame.replaceWith(next)
    frame = next
    const stateEl = el("state")
    if (stateEl) stateEl.textContent = "Waiting for bridge…"
  }

  function pushControl(
    patch: Record<string, unknown>,
    suppressReload = false,
  ) {
    if (!controlUrl) return
    let clientEventId: string | undefined
    if (suppressReload && eventsUrl) {
      clientEventId =
        "ev-" + ++eventNonce + "-" + Math.random().toString(36).slice(2, 8)
      suppressedEventIds.add(clientEventId)
      if (suppressedEventIds.size > 32) {
        const oldest = suppressedEventIds.values().next().value
        if (oldest) suppressedEventIds.delete(oldest)
      }
    }
    const payload = clientEventId ? { ...patch, clientEventId } : patch
    void fetch(controlUrl, {
      ...local,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then((res) => {
        if (!res.ok && clientEventId) suppressedEventIds.delete(clientEventId)
      })
      .catch(() => {
        if (clientEventId) suppressedEventIds.delete(clientEventId)
      })
  }

  thread.onchange = () => {
    operations.clear()
    capabilities()
    context()
    pushControl({ thread: thread.value })
  }
  theme.onchange = () => {
    colors()
    pushControl({ theme: theme.value })
  }
  palette.onchange = () => {
    colors()
    pushControl({ palette: palette.value })
  }
  agent.onchange = () => {
    capabilities()
    pushControl({ permissions: { agent: agent.value } })
  }
  storageSel.onchange = () => {
    capabilities()
    pushControl({ permissions: { storage: storageSel.value } })
  }
  dbSel.onchange = () => {
    pushControl({ permissions: { database: dbSel.value } })
  }
  if (modalSel) {
    modalSel.onchange = () => {
      capabilities()
      pushControl({ permissions: { modal: modalSel.value } })
    }
  }
  if (vaultSel) {
    vaultSel.onchange = () => {
      capabilities()
      pushControl({ permissions: { vault: vaultSel.value } })
    }
  }
  if (resSel) {
    resSel.onchange = () => {
      capabilities()
      pushControl({ permissions: { resources: resSel.value } })
    }
  }
  if (authSel) {
    authSel.onchange = () => {
      operations.clear()
      capabilities()
      pushControl({ authMode: authSel.value })
    }
  }
  if (langSel) {
    langSel.onchange = () => {
      pushControl({ language: langSel.value, reload: true }, true)
      reload()
    }
  }
  if (routeSel) {
    routeSel.onchange = () => {
      const sep = routeSel.value.indexOf("|")
      currentPath = sep >= 0 ? routeSel.value.slice(0, sep) : routeSel.value || "/"
      currentActionId = sep >= 0 ? routeSel.value.slice(sep + 1) : ""
      const idEl = el("identity")
      if (idEl)
        idEl.textContent = [pluginId, currentActionId].filter(Boolean).join(" / ")
      pushControl({ path: currentPath, actionId: currentActionId }, true)
      reload()
    }
  }
  viewport.onchange = () => {
    if (frame.style) frame.style.width = viewport.value
    pushControl({ viewport: viewport.value })
  }
  const clearBtn = el("clear")
  if (clearBtn) clearBtn.onclick = () => events.replaceChildren()
  const reloadBtn = el("reload")
  if (reloadBtn) reloadBtn.onclick = reload
  const pauseBtn = el("pause")
  if (pauseBtn) {
    pauseBtn.onclick = () => {
      operations.clear()
      suspended = !suspended
      frame.inert = suspended
      pauseBtn.textContent = suspended ? "Resume" : "Suspend"
      const stateEl = el("state")
      if (stateEl) stateEl.textContent = suspended ? "Suspended" : "Running"
      visibility()
    }
  }
  document.addEventListener("visibilitychange", visibility)
  reload()

  if (eventsUrl && typeof EventSource !== "undefined") {
    try {
      const es = new EventSource(eventsUrl)
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as {
            type?: string
            seq?: number
            state?: DevSimState
            reload?: boolean
            clientEventId?: string
          }
          if (msg.type === "db-changed") {
            send("db-changed", { type: "db-changed", seq: msg.seq ?? ++seq })
          } else if (msg.type === "control-update" && msg.state) {
            const ownEcho =
              typeof msg.clientEventId === "string" &&
              suppressedEventIds.delete(msg.clientEventId)
            applyStateToControls(msg.state)
            colors()
            capabilities()
            context()
            if (msg.reload && !ownEcho) {
              reload()
            }
          }
        } catch {}
      }
    } catch {}
  }

  let previous: string | undefined
  async function poll() {
    try {
      const response = await fetch("./revision", {
        ...local,
        signal: AbortSignal.timeout(5000),
      })
      const { revision } = (await response.json()) as { revision: string }
      if (!response.ok || typeof revision !== "string")
        throw new Error("Invalid revision")
      if (previous !== undefined && previous !== revision) reload()
      previous = revision
      const watchEl = el("watch")
      if (watchEl) watchEl.textContent = "Watching files"
    } catch {
      const watchEl = el("watch")
      if (watchEl) watchEl.textContent = "Watch offline · retrying"
    }
    setTimeout(poll, 1000)
  }
  if (!frozen) void poll()
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

export function devShell(options: Options): string {
  const {
    pluginId,
    actionId,
    hasDatabase,
    frozen,
    framePrefix = "./frame",
    routes = [{ label: "/", path: "/", actionId }],
    eventsUrl = "",
    bridgeEventUrl = "",
    controlUrl = "",
    tabContextId = "",
  } = options
  const baseState = defaultSimState({ actionId })
  const state: DevSimState = {
    ...baseState,
    ...options.initialState,
    permissions: {
      ...baseState.permissions,
      ...(options.initialState?.permissions ?? {}),
    },
  }
  const themes = options.themes ?? []
  const palettes = [undefined, ...themes].map(theme => ({
    id: theme?.id ?? "",
    light: resolveTheme("light", theme?.light).tokens,
    dark: resolveTheme("dark", theme?.dark).tokens,
  }))
  const config = JSON.stringify({
    palettes,
    dashboardActions: options.dashboardActions ?? [],
    dashboardMethods: [
      ...dashboardCapabilities(options.dashboardActions ?? []),
      ...(options.providerAccounts?.includes("read") ? ["accounts.list"] : []),
      ...(options.providerAccounts?.includes("switch")
        ? ["accounts.requestSwitch"]
        : []),
    ],
    providerAccounts: options.providerAccounts ?? [],
    pluginId,
    actionId,
    hasDatabase,
    frozen,
    framePrefix,
    routes,
    state,
    eventsUrl,
    bridgeEventUrl,
    controlUrl,
    tabContextId,
  }).replaceAll("<", "\\u003c")

  const routeOptions = routes
    .map((r) => {
      const value = `${r.path}|${r.actionId}`
      const selected =
        r.path === state.path && r.actionId === state.actionId ? " selected" : ""
      return `<option value="${escapeHtml(value)}"${selected}>${escapeHtml(r.label)}</option>`
    })
    .join("")

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-src 'self'; connect-src 'self'; base-uri 'none'">
<title>Plugin simulator · Open Bot</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#10151f;color:#edf2fa;font:14px/1.5 system-ui;color-scheme:dark}
header,.row,section{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,section,aside{background:#171e2b;padding:16px;border:1px solid #303b50}
header{padding:14px 22px}h1,h2,p{margin:0}h1{font-size:18px}h2{font-size:15px}
small,label,p{color:#bdc8da;font-size:13px}code{overflow-wrap:anywhere;color:#89e4ce}#watch,.row button{margin-left:auto}
main{display:grid;grid-template-columns:minmax(0,1fr) 330px;gap:14px;padding:14px}
section{grid-column:1/-1;border-radius:12px;align-items:end}label{flex:1 1 120px;display:grid;gap:4px}
button,select{font:inherit;min-width:0;color:#f0f5ff;background:#232e41;border:1px solid #52617a;padding:8px 10px;border-radius:7px;cursor:pointer;min-height:40px}
button:hover,select:hover{border-color:#89e4ce}#reload{background:#89e4ce;color:#102920;font-weight:650}
:focus-visible{outline:3px solid #ffce7a;outline-offset:2px}
article,aside{min-width:0;border-radius:12px;height:max(470px,calc(100dvh - 200px));overflow:auto}
article{background:radial-gradient(#39465c 1px,transparent 1px) 0 0/16px 16px}
iframe{display:block;margin:auto;width:100%;height:100%;border:0;background:white;border-radius:10px}iframe[inert]{opacity:.55}
aside{display:flex;flex-direction:column;gap:12px}fieldset{border:0;padding:0;margin:0;min-width:0;display:grid;gap:8px}
legend{font-weight:650;padding:0 0 8px}fieldset label{grid-template-columns:1fr 55%;align-items:center}
#events{overflow:auto;flex:1;overflow-wrap:anywhere;font:12px/1.6 ui-monospace,monospace}#events:empty:before{content:'Waiting for events…'}
details{border-top:1px solid #354259}summary{cursor:pointer;padding:9px 3px;color:#a9d6ff}pre{white-space:pre-wrap;margin:0 0 12px}
body[data-stage="1"] header,body[data-stage="1"] section,body[data-stage="1"] aside{display:none}
body[data-stage="1"] main{display:block;padding:0}
body[data-stage="1"] article{position:fixed;inset:0;width:100vw;height:100vh;height:100dvh;border:0;border-radius:0;background:transparent;overflow:hidden}
body[data-stage="1"] iframe{width:100%;height:100%;border-radius:0}
@media(max-width:850px){main{grid-template-columns:minmax(0,1fr);padding:8px}article{height:60dvh;min-height:360px}aside{height:540px}section{gap:8px;padding:12px}}
</style></head><body${state.stageOnly ? ' data-stage="1"' : ""}>
<header><h1>Open Bot · Plugin simulator</h1><code id="identity"></code><small id="watch" role="status">${frozen ? "Frozen build" : "Starting watch…"}</small></header>
<main><section aria-label="Preview controls">
<label>Route<select id="route">${routeOptions}</select></label>
<label>Auth mode<select id="authMode"><option value="owner">Owner (dashboard)</option><option value="public">Public (/hooks)</option><option value="expired">Expired frame (401)</option></select></label>
<label>Language<select id="language"><option value="en">English</option><option value="fr">Français</option></select></label>
<label>Mock thread<select id="thread"><option value="dev-a" data-persona="assistant">Launch plan</option><option value="dev-b" data-persona="designer">Design review</option><option value="">No thread</option></select></label>
<label>Plugin theme<select id="theme"><option value="light">Light</option><option value="dark">Dark</option></select></label>
<label>Palette<select id="palette"><option value="">Built-in</option>${themes
    .map(theme => `<option value="${escapeHtml(theme.id)}">${escapeHtml(theme.name)}</option>`)
    .join("")}</select></label>
<label>Viewport<select id="viewport"><option value="100%">Fit available</option><option value="390px">Phone · 390 px</option><option value="400px">Split · 400 px</option><option value="768px">Tablet · 768 px</option><option value="1280px">Desktop · 1280 px</option><option value="pane" disabled>Plugin width</option></select></label>
<small role="status" id="state"></small><button id="pause">Suspend</button><button id="reload">Reload frame</button></section>
<article aria-label="Sandbox preview"><iframe sandbox="allow-scripts allow-forms allow-popups" referrerpolicy="no-referrer" allow="microphone 'src'; camera 'src'; autoplay 'src'; geolocation 'src'; midi 'src'; display-capture 'src'" title="Local plugin preview"></iframe></article>
<aside aria-label="Simulator tools"><fieldset><legend>Simulated permissions</legend>
${options.dashboardActions?.length ? '<label>Dashboard actions<select id="dashboardMode"><option value="deny">Deny</option><option value="allow">Mock receipts only</option></select></label>' : ""}
${options.providerAccounts?.length ? '<label>Account switch<select id="accountsMode"><option value="deny">Deny</option><option value="allow">Mock switch</option></select></label>' : ""}
<label>Agent request<select id="agent"><option value="deny">Deny</option><option value="sent">Mock sent</option><option value="queued">Mock queued</option></select></label>
<label>Storage<select id="storage"><option value="allow">In memory</option><option value="deny">Deny</option></select></label>
<label>Database<select id="database" ${hasDatabase ? "" : "disabled"}><option value="allow">${hasDatabase ? "Disposable" : "Not declared"}</option><option value="deny">Deny</option></select></label>
<label>Modals<select id="modal"><option value="allow">Allow</option><option value="deny">Deny</option></select></label>
<label>Vault<select id="vault"><option value="allow">Allow</option><option value="deny">Deny</option></select></label>
<label>Resources<select id="resources"><option value="cancel">Cancel</option><option value="allow">Mock file</option><option value="deny">Deny</option></select></label>
<p>Local data only. Agent requests return a receipt without sending a message.</p></fieldset>
<div class="row"><h2>Bridge events</h2><button id="clear">Clear</button></div>
<small>Latest 100 · ← from frame · → to frame</small><div tabindex="0" role="region" aria-label="Event inspector" id="events"></div></aside></main>
<script>(${host.toString()})(${config},${dashboardParserScript()})</script></body></html>`
}
