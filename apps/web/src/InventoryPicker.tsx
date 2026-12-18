import { useCallback, useEffect, useId, useRef, useState } from "react"
import { api } from "./api"
import { CloseIcon, RefreshIcon, SearchIcon } from "./icons"
import "./InventoryPicker.css"

export type InventoryModel = {
  id: string
  name?: string
  deprecated?: boolean
  preview?: boolean
  dimensions?: number
  unsupported?: boolean
}

type Kind = "image" | "video" | "model3d" | "system1" | "watchdog" | "stt" | "tts" | "embedding" | "vlm"
type InventoryError =
  | "unauthorized"
  | "forbidden"
  | "rate_limited"
  | "timeout"
  | "network"
  | "upstream"
  | "invalid"
  | "invalid_account"
type Inventory = {
  models: InventoryModel[]
  source: "vault" | "saved" | "none"
  hasAccountId: boolean
  hasGatewayId?: boolean
  hasVaultKey?: boolean
  status: "live" | "cached" | "builtin" | "missing" | "failed" | "loading"
  updatedAt: number | null
  error?: InventoryError
}

const FAILED_REASON: Record<InventoryError, string> = {
  unauthorized: "Refresh failed (API key rejected)",
  forbidden: "Refresh failed (key lacks model-list permission)",
  rate_limited: "Refresh failed (rate limited)",
  timeout: "Refresh failed (timed out)",
  network: "Refresh failed (provider unreachable)",
  upstream: "Refresh failed (provider error)",
  invalid: "Refresh failed (unexpected model list)",
  invalid_account: "Refresh failed (invalid Cloudflare account ID)",
}

const interval = 15 * 60_000
const empty: Inventory = {
  models: [], source: "none", hasAccountId: false, status: "builtin", updatedAt: null,
}

export function useInventory(
  scope: "personal" | "team",
  kind: Kind,
  provider: string,
  enabled = true,
) {
  const key = enabled && provider ? new URLSearchParams({ scope, kind, provider }).toString() : ""
  const [state, setState] = useState({ key: "", data: empty, loading: false })
  const manual = useRef<() => void>(() => {})
  const refresh = useCallback(() => manual.current(), [])

  useEffect(() => {
    let data: Inventory = key ? { ...empty, status: "loading" } : empty
    setState({ key, data, loading: !!key })
    if (!key) return
    let pending: AbortController | undefined
    async function load(force = false) {
      if (!force && (document.hidden || pending)) return
      pending?.abort()
      pending = new AbortController()
      const { signal } = pending
      setState({ key, data, loading: true })
      try {
        const result = await api<Inventory>(
          `/api/model-inventory?${key}${force ? "&refresh=1" : ""}`,
          { signal },
        )
        if (signal.aborted) return
        if (!Array.isArray(result.models)) throw Error("Invalid inventory")
        data = result
      } catch (error) {
        if (signal.aborted) return
        if (error && typeof error === "object" && "status" in error &&
          [401, 403, 409].includes(Number(error.status))) data = empty
        data = { ...data, status: "failed", error: undefined }
      }
      pending = undefined
      setState({ key, data, loading: false })
    }
    const check = () => void load()
    const invalidate = (event: Event) => {
      const path = (event as CustomEvent<string>).detail
      const section = { stt: "voice", tts: "voice", embedding: "viking", vlm: "viking", watchdog: "watchdog/config" } as const
      const route = Object.hasOwn(section, kind) ? section[kind as keyof typeof section] : kind
      if (scope === "team" ? !path.startsWith("/api/admin/team") :
        !["/api/keys", "/api/admin/team", "/api/admin/team/import", `/api/${route}`].includes(path)) return
      pending?.abort()
      pending = undefined
      data = { ...empty, status: "loading" }
      setState({ key, data, loading: true })
      check()
    }
    window.addEventListener("ob-inventory-change", invalidate)
    window.addEventListener("online", check)
    manual.current = () => void load(true)
    check()
    const timer = window.setInterval(check, interval)
    window.addEventListener("focus", check)
    document.addEventListener("visibilitychange", check)
    return () => {
      pending?.abort()
      manual.current = () => {}
      window.clearInterval(timer)
      window.removeEventListener("focus", check)
      window.removeEventListener("ob-inventory-change", invalidate)
      window.removeEventListener("online", check)
      document.removeEventListener("visibilitychange", check)
    }
  }, [key, kind, scope])

  // Don't expose the previous scope even during the render before effect cleanup.
  if (state.key !== key) {
    const data: Inventory = key ? { ...empty, status: "loading" } : empty
    return { ...data, loading: !!key, refresh }
  }
  return { ...state.data, loading: state.loading, refresh }
}

type PickerInventory = ReturnType<typeof useInventory> & { credentialsDirty?: boolean }

// Keep credential provenance for vault locks, but never validate a draft or
// infer dimensions using models fetched with different credentials.
export function draftInventory(
  inventory: ReturnType<typeof useInventory>,
  credentialsDirty: boolean,
): PickerInventory {
  return credentialsDirty ? { ...inventory, models: [], credentialsDirty } : inventory
}

export function credentialsChanged(
  draft: Record<string, string | undefined>,
  saved: Record<string, string | undefined>,
  fields = Object.keys(draft),
) {
  return fields.some(key => (draft[key]?.trim() ?? "") !== (saved[key]?.trim() ?? ""))
}

type Props = {
  inventory: PickerInventory
  credentialsDirty?: boolean
  value: string
  onChange: (value: string) => void
  options: { id: string; label: string }[]
  label: string
  allowCustom: boolean
  disabled?: boolean
  placeholder?: string
}

type Choice = { name: string; badge: string }

export function InventoryPicker({
  inventory, value, onChange, options, label, allowCustom, disabled, placeholder,
  credentialsDirty = inventory.credentialsDirty,
}: Props) {
  const id = useId()
  const [mode, setMode] = useState<"list" | "custom" | "search">("list")
  const trigger = useRef<HTMLButtonElement>(null)
  const select = useRef<HTMLSelectElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState("")
  const { models, status, updatedAt, loading, error: failureReason } = credentialsDirty
    ? { ...empty, loading: false } : inventory
  const labels = new Map(options.map(o => [o.id, o.label]))
  const listed = status === "live" || status === "cached" || models.length > 0
  const choices = new Map<string, Choice>()
  const hidden = new Set(models.filter(m => m.unsupported).map(m => m.id))
  if (listed) {
    for (const m of models) {
      if (hidden.has(m.id)) continue
      const name = labels.get(m.id) || m.name || m.id
      choices.set(m.id, { name, badge: [m.deprecated && "Deprecated", m.preview && "Preview"].filter(Boolean).join(" · ") })
    }
  } else {
    for (const [key, name] of labels) choices.set(key, { name, badge: "" })
  }
  const editing = allowCustom && mode === "custom"
  const searching = mode === "search" && !disabled
  const search = query.trim().toLowerCase()
  const matches = searching ? [...choices].filter(([key, { name, badge }]) => `${key} ${name} ${badge}`.toLowerCase().includes(search)) : []
  // Enter should prefer a pasted ID over an earlier substring match.
  const exact = matches.findIndex(([key]) => key === query.trim())
  if (exact > 0) matches.unshift(...matches.splice(exact, 1))
  function closeSearch() {
    setQuery("")
    setMode("list")
    trigger.current?.focus()
  }
  function choose(key: string) {
    setQuery("")
    setMode("list")
    select.current?.focus()
    onChange(key)
  }
  const current = models.find(m => m.id === value)
  const failedNote =
    failureReason && Object.hasOwn(FAILED_REASON, failureReason)
      ? FAILED_REASON[failureReason]
      : "Refresh failed"
  const notes = [{
    loading: "Loading models…", live: "Provider list", cached: "Cached list",
    builtin: "Built-in list", missing: "Credentials missing", failed: failedNote,
  }[status]]
  if ((status === "failed" || status === "missing") && choices.size) {
    notes.push(listed ? "Using last known list" : "Using built-in list")
  }
  if (loading && status !== "loading") notes.push("Refreshing…")
  if (updatedAt !== null) {
    const date = new Date(updatedAt)
    const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    const stamp = date.toDateString() === new Date().toDateString() ? time : date.toLocaleDateString()
    notes.push(stamp)
    if (Date.now() - updatedAt >= interval) notes.push("May be stale")
  }
  if (hidden.size) notes.push(`${hidden.size} unsupported hidden`)
  const warnings: string[] = []
  if (hidden.has(value)) warnings.push("Unsupported")
  else if (value && listed && !current) warnings.push("Not listed")
  if (current?.deprecated) warnings.push("Deprecated")
  if (current?.preview) warnings.push("Preview")
  if (credentialsDirty) {
    if (!choices.size) notes.length = 0
    notes.push("Save credentials to refresh models")
  } else if (!loading && !choices.size) notes.push("No models available")

  return (
    <div className="ob-inventory">
      <div className="ob-inventory-row">
        <div className="ob-inventory-field">
        <label htmlFor={id}>{editing ? `${label} · custom ID` : label}</label>
        {editing ? (
          <input id={id} aria-describedby={`${id}-status`} autoFocus autoCapitalize="none" autoComplete="off" spellCheck={false}
            disabled={disabled} value={value} placeholder={placeholder ?? "Model ID"}
            onInput={e => onChange(e.currentTarget.value)} />
        ) : (
          <select ref={select} id={id} aria-describedby={`${id}-status`} title={value}
            disabled={disabled || !choices.size} value={value} onChange={e => choose(e.currentTarget.value)}>
            {!choices.has(value) && (
              <option disabled value={value}>{value || placeholder || "Select a model"}</option>
            )}
            {[...choices].map(([key, { name, badge }]) => <option key={key} value={key}>
              {[name, key !== name && key, key !== value && badge].filter(Boolean).join(" · ")}
            </option>)}
          </select>
        )}
        </div>
        {!editing && (choices.size > 0 || searching) && (
          <button ref={trigger} type="button" disabled={disabled} aria-expanded={searching}
            aria-label={searching ? `Close ${label} search` : `Search ${label}`} onClick={() => searching ? closeSearch() : setMode("search")}>
            {searching ? <><CloseIcon />Close</> : <><SearchIcon />Search</>}
          </button>
        )}
        {allowCustom && (
          <button type="button" disabled={disabled} onClick={() => {
            setQuery("")
            setMode(editing ? "list" : "custom")
          }}>{editing ? "List" : "Custom"}</button>
        )}
        <button type="button" disabled={disabled || loading || credentialsDirty}
          title={credentialsDirty ? "Save credentials to refresh models" : "Refresh models"}
          aria-label={`Refresh ${label} inventory`} onClick={inventory.refresh}><RefreshIcon /></button>
      </div>
      {searching && (
        <div className="ob-inventory-search" onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (e.key === "Escape") {
            e.preventDefault()
            e.stopPropagation()
            closeSearch()
          }
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
          e.preventDefault()
          const items = [...e.currentTarget.querySelectorAll<HTMLElement>("input, button")]
          const next = items.indexOf(e.target as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1)
          items.at(next % items.length)?.focus()
        }}>
          <input type="search" autoFocus value={query} autoComplete="off" autoCapitalize="none" spellCheck={false}
            aria-label={`Search ${label} by name or ID`} placeholder="Search by name or ID"
            aria-describedby={`${id}-hint`} onInput={e => {
              setQuery(e.currentTarget.value)
              if (results.current) results.current.scrollTop = 0
            }} onKeyDown={e => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return
              e.preventDefault()
              if (matches.length) choose(matches[0][0])
            }} />
          <div id={`${id}-hint`} role="status">
            {matches.length ? <>{matches.length} of {choices.size}<span className="ob-inventory-keys"> · ↑ ↓ navigate · Enter selects · Esc closes</span></> : "No matches. Try another name or ID."}
          </div>
          <div ref={results} className="ob-inventory-results">
            {matches.map(([key, { name, badge }]) => (
              <button type="button" key={key} aria-current={key === value} onClick={() => choose(key)}>
                <span>{name}{key !== name && <code>{key}</code>}</span>
                {badge && <strong>{badge}</strong>}{key === value && "✓"}
              </button>
            ))}
          </div>
        </div>
      )}
      <div id={`${id}-status`} role="status" className="ob-inventory-status">
        {warnings.map(text => <strong key={text}>{text}</strong>)}
        <span>{notes.join(" · ")}</span>
      </div>
    </div>
  )
}
