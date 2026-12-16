import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useRef, useState } from "react"
import { api } from "./api"
import { useDirtyFlag } from "./dirty-form"
import Stack from "./stack"

type Settings = {
  enabled: boolean
  priority: number
  scope: "all" | "thread" | "folder" | "persona"
  target: string
  failure: "block" | "skip"
}

type Plugin = {
  pluginId: string
  installId: string
  digest: string
  name: string
  enabled: boolean
  permissions: {
    read: true
    modify?: boolean
    cancel?: boolean
    stream?: boolean
    events: string[]
  }
  settings: Settings
  last?: { event: string; ms: number; action: string; at: number | string }
}

const endpoint = "/api/message-middleware"
const field = {
  display: "block", width: "100%", boxSizing: "border-box", marginTop: 4,
  padding: 10, borderRadius: 8, border: "1px solid var(--ob-border)",
  background: "var(--ob-surface)", color: "var(--ob-text)", font: "inherit",
} as const

type Target = { id: string; name?: string; title?: string }
type Scope = Exclude<Settings["scope"], "all">

async function targets(scope: Scope) {
  if (scope === "folder") return (await api<{ dirs: Target[] }>("/api/thread-dirs")).dirs
  if (scope === "persona") return (await api<{ personas: Target[] }>("/api/personas")).personas
  return api<Target[]>("/api/opencode/session")
}

function TargetPicker({ scope, value, change }: {
  scope: Scope
  value: string
  change: (value: string) => void
}) {
  const list = useId()
  const [options, setOptions] = useState<Target[]>()
  useEffect(() => {
    let current = true
    targets(scope).then(rows => {
      if (current) setOptions(Array.isArray(rows) ? rows : [])
    }).catch(() => { if (current) setOptions([]) })
    return () => { current = false }
  }, [scope])
  return (
    <div>
      <label>
        {scope === "thread" ? "Thread" : scope === "folder" ? "Folder" : "Persona"} ID
        <input style={field} required list={list} value={value} autoComplete="off" placeholder="Choose or enter ID"
          onInput={e => change(e.currentTarget.value)} />
      </label>
      <datalist id={list}>
        {options?.map(row => <option key={row.id} value={row.id} label={row.name || row.title} />)}
      </datalist>
      {options?.length === 0 && <small>No suggestions available. Enter an ID.</small>}
    </div>
  )
}

function MiddlewareCard({ plugin, busy, save }: {
  plugin: Plugin
  busy: boolean
  save: (settings: Settings) => Promise<void>
}) {
  const { permissions, settings, last } = plugin
  const access = useId()
  const [draft, setDraft] = useState<Settings>()
  const [error, setError] = useState("")
  const [saved, setSaved] = useState(false)
  const form = draft ?? settings
  const validPriority = Number.isInteger(form.priority) && form.priority >= 0 && form.priority <= 100
  const needsTarget = form.scope !== "all" && !form.target.trim()
  const canSave = draft && !busy && validPriority && !needsTarget
  useDirtyFlag(!!draft)

  function edit(patch: Partial<Settings>) {
    const next = { ...form, ...patch }
    setDraft((Object.keys(settings) as (keyof Settings)[]).some(k => next[k] !== settings[k]) ? next : undefined)
    setSaved(false)
    setError("")
  }

  async function submit() {
    if (!canSave) return
    setError("")
    try {
      await save({ ...form, target: form.scope === "all" ? "" : form.target.trim() })
      setDraft(undefined)
      setSaved(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save middleware settings.")
    }
  }

  return (
    <Paper variant="outlined" sx={{ p: 2, minWidth: 0, overflowWrap: "anywhere" }}>
      <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <legend><strong>{plugin.name}</strong> ({plugin.pluginId}) · {settings.enabled ? "On" : "Off"}</legend>
        <Stack spacing={1.5} sx={{ mt: 1 }}>
          {!plugin.enabled && <Alert severity="info">Plugin disabled. Middleware won’t run until you enable the plugin under Installed.</Alert>}
          <div id={access}>
            When enabled, this plugin can read message content in the selected scope.
            {permissions.modify && " It can modify messages."}
            {permissions.cancel && " It can cancel messages."}
            {permissions.stream && " It can access streaming content."}
            <div>Events: {permissions.events.join(", ")}</div>
          </div>
          <label>
            <input type="checkbox" checked={form.enabled} aria-describedby={access}
              onChange={e => edit({ enabled: e.currentTarget.checked })} /> Enable message middleware
          </label>
          <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 13rem),1fr))" }}>
            <label>Scope
              <select style={field} value={form.scope}
                onChange={e => edit({ scope: e.currentTarget.value as Settings["scope"], target: "" })}>
                <option value="all">All threads</option>
                <option value="thread">One thread</option>
                <option value="folder">One folder</option>
                <option value="persona">One persona</option>
              </select>
            </label>
            {form.scope !== "all" && <TargetPicker key={form.scope} scope={form.scope} value={form.target} change={target => edit({ target })} />}
            <label>Priority (0–100)
              <input style={field} type="number" required min={0} max={100} step={1}
                aria-invalid={!validPriority} value={Number.isNaN(form.priority) ? "" : form.priority}
                onInput={e => edit({ priority: e.currentTarget.valueAsNumber })} />
            </label>
            <label>On failure
              <select style={field} value={form.failure} onChange={e => edit({ failure: e.currentTarget.value as Settings["failure"] })}>
                <option value="block">Block the message</option>
                <option value="skip">Skip plugin and continue</option>
              </select>
            </label>
          </div>
          <Typography variant="body2">
            {last ? `Last run: ${last.event} · ${last.action} · ${last.ms} ms · ${new Date(last.at).toLocaleString()}` : "No runs recorded."}
          </Typography>
          {error && <div role="alert">{error}</div>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <Button variant="contained" size="small" disabled={!canSave} onClick={() => void submit()}>Save</Button>
            <Button size="small" disabled={!draft || busy} onClick={() => edit(settings)}>Discard</Button>
            <output>{!validPriority ? "Enter a whole number from 0 to 100." : needsTarget ? `Enter a ${form.scope} ID.` : draft ? "Unsaved changes" : saved ? "Saved" : ""}</output>
          </div>
        </Stack>
      </fieldset>
    </Paper>
  )
}

export function MiddlewareSettings({ active }: { active: boolean }) {
  const [plugins, setPlugins] = useState<Plugin[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  // Both reads and writes replace the list. Never race a refresh against a save.
  const pending = useRef(false)
  const request = useCallback(async (body?: Pick<Plugin, "pluginId" | "installId" | "digest" | "settings">) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError("")
    try {
      const result = await api<{ plugins: Plugin[] }>(endpoint, body ? {
        method: "PUT", body: JSON.stringify(body),
      } : undefined)
      setPlugins(result.plugins)
    } catch (err) {
      if (body) throw err
      setError(err instanceof Error ? err.message : "Could not load middleware settings.")
    } finally {
      pending.current = false
      setBusy(false)
    }
  }, [])
  useEffect(() => { if (active) void request() }, [active, request])

  if (!active && !plugins) return null
  return (
    <div hidden={!active}>
      <Stack spacing={2}>
        <div>
          <strong>Message middleware</strong>{" "}
          <Button size="small" disabled={busy} onClick={() => void request()}>Refresh</Button>
          <Typography variant="body2">Review each plugin’s access before enabling it. Changes apply when you save.</Typography>
        </div>
        {busy && <output>Updating middleware…</output>}
        {error && <div role="alert">{error}</div>}
        {plugins?.length === 0 && <Typography>No installed plugins provide message middleware.</Typography>}
        {plugins?.map(plugin => (
          <MiddlewareCard key={`${plugin.pluginId}:${plugin.installId}:${plugin.digest}`} plugin={plugin} busy={busy}
            save={settings => request({ pluginId: plugin.pluginId, installId: plugin.installId, digest: plugin.digest, settings })} />
        ))}
      </Stack>
    </div>
  )
}
