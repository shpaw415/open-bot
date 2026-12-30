import Button from "@shpaw415/mui-lite/Button"
import { useState } from "react"
import { api } from "./api"
import type { InstalledPluginInfo } from "./plugin-ui"

type Binding = {
  consumer: string
  version: string
  binding: string
  interface: string
  methods: {
    name: string
    input: Record<string, string>
    output: Record<string, string>
  }[]
  choices: { id: string; version: string; revision: string }[]
  current: { id: string; provider: string; active: boolean } | null
}
type Catalog = { imports: Binding[] }
const path = "/api/plugins/services"
function fields(spec: Record<string, string>) {
  return Object.entries(spec)
    .map(([k, v]) => k + " " + v)
    .join(", ")
}

function Selector({
  item,
  fr,
  save,
  busy,
}: {
  item: Binding
  fr: boolean
  busy: boolean
  save: (revision: string | null) => void
}) {
  const [selection, setSelection] = useState("")
  const choice = item.choices.find((p) => p.revision === selection)
  return (
    <div style={{ marginBlock: 12, display: "grid", gap: 6, maxWidth: 340 }}>
      <strong>
        {item.binding} · {item.interface}
      </strong>
      {item.methods.map((m) => (
        <code key={m.name}>
          {m.name}({fields(m.input)}) → {fields(m.output)}
        </code>
      ))}
      <span>
        {fr ? "Fournisseur actuel" : "Current provider"} ·{" "}
        {item.current?.provider ?? (fr ? "Aucun" : "None")}
        {item.current &&
          !item.current.active &&
          (fr ? " (autorisation expirée)" : " (grant expired)")}
      </span>
      {item.choices.length ? (
        <>
          <label>
            {fr ? "Fournisseur compatible" : "Compatible provider"}
            <select
              style={{ display: "block", maxWidth: "100%", width: "100%" }}
              value={selection}
              disabled={busy}
              onChange={(e) => setSelection(e.target.value)}
            >
              <option value="">{fr ? "Choisir…" : "Select…"}</option>
              {item.choices.map((c) => (
                <option key={c.id} value={c.revision}>
                  {c.id} v{c.version}
                </option>
              ))}
            </select>
          </label>
          {choice && (
            <span>
              {fr
                ? `${item.consumer} peut envoyer les champs indiqués à ${choice.id} pour ces méthodes.`
                : `${item.consumer} can send the listed fields to ${choice.id} for these methods.`}
            </span>
          )}
          <Button
            size="small"
            variant="contained"
            disabled={
              busy ||
              !choice ||
              (item.current?.active && item.current.provider === choice.id)
            }
            onClick={() => save(selection)}
          >
            {fr ? "Autoriser ces méthodes" : "Authorize these methods"}
          </Button>
        </>
      ) : (
        <span>
          {fr
            ? "Aucun fournisseur compatible et approuvé."
            : "No compatible approved provider is enabled."}
        </span>
      )}
      {item.current && (
        <Button size="small" disabled={busy} onClick={() => save(null)}>
          {fr ? "Révoquer" : "Revoke access"}
        </Button>
      )}
    </div>
  )
}

export function PluginServices({
  plugin,
  fr,
}: {
  plugin: InstalledPluginInfo
  fr: boolean
}) {
  const [items, setItems] = useState<Binding[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  if (!plugin.serviceConsumer && !plugin.serviceInterfaces?.length) return null
  async function load(item?: Binding, revision?: string | null) {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const result = await api<Catalog>(
        path,
        item
          ? {
              method: "PUT",
              body: JSON.stringify({
                consumer: item.consumer,
                binding: item.binding,
                current: item.current?.id ?? null,
                provider: revision
                  ? item.choices.find((c) => c.revision === revision)?.id
                  : null,
                revision,
              }),
            }
          : { cache: "no-store" },
      )
      setItems(result.imports.filter((i) => i.consumer === plugin.pluginId))
    } catch (e) {
      setError(e instanceof Error ? e.message : fr ? "Service indisponible" : "Service unavailable")
    } finally {
      setBusy(false)
    }
  }
  if (!plugin.serviceConsumer)
    return (
      <div style={{ fontSize: 13 }}>
        Services · {plugin.serviceInterfaces?.join(", ")}
      </div>
    )
  return (
    <details
      style={{ fontSize: 13, whiteSpace: "normal", overflowWrap: "anywhere" }}
      onToggle={(e) => {
        if (e.currentTarget.open) void load()
      }}
    >
      <summary style={{ cursor: "pointer" }}>
        {fr ? "Services et autorisations" : "Services and permissions"}
      </summary>
      {error && <div role="alert">{error}</div>}
      {items.map((item) => (
        <Selector
          key={item.binding + ":" + item.current?.id}
          item={item}
          fr={fr}
          busy={busy}
          save={(v) => void load(item, v)}
        />
      ))}
      <Button size="small" disabled={busy} onClick={() => void load()}>
        {busy ? "…" : fr ? "Actualiser" : "Refresh"}
      </Button>
    </details>
  )
}
