import { useState } from "react"
import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"

type Model = {
  id: string
  kind: string
  binding: string
  execution: string
  destination: string
  plugin?: string
}
type Access = {
  models: Model[]
  consumers: { plugin: string; revision: string; scopes: string[] }[]
  grants: {
    id: string
    plugin: string | null
    model: string
    mode: string
    expires: number
    tokens: number
    calls: number
  }[]
  desktopAvailable?: boolean
}
const endpoint = "/api/providers/grants"

export function ConnectorAccess({ fr }: { fr: boolean }) {
  const [data, setData] = useState<Access>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [consumer, setConsumer] = useState("")
  const [model, setModel] = useState("")
  const [minutes, setMinutes] = useState(15)
  const [key, setKey] = useState("")
  const [confirmed, setConfirmed] = useState(false)
  const [receipt, setReceipt] = useState("")
  const owner = data?.consumers.find((c) => c.revision === consumer)
  const models = data?.models.filter(
    (m) =>
      !consumer ||
      (owner &&
        m.plugin !== owner.plugin &&
        owner.scopes.includes(
          m.kind === "chat"
            ? "chat"
            : m.kind === "embedding"
              ? "embeddings"
              : "media",
        ) &&
        (m.execution === "inference" || owner.scopes.includes(m.execution))),
  )
  const target = models?.find((m) => m.binding === model)
  const desktop = target?.execution === "desktop"
  async function update(body?: object) {
    setError(false)
    setBusy(true)
    setKey("")
    setReceipt("")
    try {
      if (body) {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        if (!res.ok) throw Error()
        const result = await res.json()
        setKey(result.token ?? "")
        setReceipt(result.model ?? "")
        setConfirmed(false)
        setModel("")
      }
      const res = await fetch(endpoint, { cache: "no-store" })
      if (!res.ok) throw Error()
      setData(await res.json())
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Paper style={{ padding: 16, marginBlock: 16, overflowWrap: "anywhere" }}>
      <strong>{fr ? "Accès aux modèles IA" : "AI model access"}</strong>
      <p>
        {fr
          ? "Autorisez un outil externe ou une extension à utiliser un modèle. Les requêtes peuvent être facturées."
          : "Allow an external tool or plugin to use one model. Requests may incur charges."}
      </p>
      <Button disabled={busy} onClick={() => update()}>
        {data
          ? fr
            ? "Actualiser"
            : "Refresh"
          : fr
            ? "Gérer les accès"
            : "Manage access"}
      </Button>
      {busy && <output>{fr ? "Chargement…" : "Loading…"}</output>}
      {error && (
        <p role="alert">
          {fr
            ? "Accès indisponible. Actualisez et vérifiez les autorisations."
            : "Access unavailable. Refresh and check permissions."}
        </p>
      )}
      {key && (
        <div>
          <p aria-live="polite">
            {fr
              ? "Copiez cette clé maintenant. Elle ne sera plus affichée."
              : "Copy this key now. It is shown only once."}
          </p>
          <code>{location.origin}/api/ai/v1</code>
          <br />
          <code>{key}</code>
          <Button onClick={() => setKey("")}>{fr ? "Masquer" : "Hide"}</Button>
        </div>
      )}
      {receipt && (
        <output>
          {fr ? "Accès accordé" : "Access granted"} · <code>{receipt}</code>
        </output>
      )}
      {data && (
        <>
          {data.desktopAvailable === false && (
            <p>
              {fr
                ? "Catalogue du bureau indisponible. Ouvrez le bureau et actualisez."
                : "Desktop catalog unavailable. Open the desktop and refresh."}
            </p>
          )}
          <fieldset
            disabled={busy}
            style={{ display: "grid", gap: 12, minWidth: 0, marginBlock: 12 }}
          >
            <legend>{fr ? "Nouvel accès" : "New grant"}</legend>
            <label>
              {fr ? "Application" : "Application"}{" "}
              <select
                style={{ maxWidth: "100%" }}
                value={consumer}
                onChange={(e) => {
                  setConsumer(e.target.value)
                  setModel("")
                  setConfirmed(false)
                }}
              >
                <option value="">
                  {fr ? "Outil externe (clé API)" : "External tool (API key)"}
                </option>
                {data.consumers.map((c) => (
                  <option key={c.revision} value={c.revision}>
                    {c.plugin} · {c.scopes.join(", ")}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {fr ? "Modèle" : "Model"}{" "}
              <select
                value={model}
                style={{ maxWidth: "100%" }}
                onChange={(e) => {
                  setModel(e.target.value)
                  setConfirmed(false)
                  setMinutes(15)
                }}
              >
                <option value="">
                  {fr ? "Choisir un modèle" : "Select a model"}
                </option>
                {models?.map((m) => (
                  <option key={m.binding} value={m.binding}>
                    {m.id} · {m.execution}
                  </option>
                ))}
              </select>
            </label>
            {target && (
              <span>
                {fr ? "Destination des données" : "Data destination"} ·{" "}
                <code dir="ltr">{target.destination}</code>
              </span>
            )}
            <label>
              {fr ? "Durée" : "Duration"}{" "}
              <select
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
              >
                {(desktop ? [5, 15] : [5, 15, 60, 1440]).map((n) => (
                  <option key={n} value={n}>
                    {n} min
                  </option>
                ))}
              </select>
            </label>
            {desktop && (
              <label>
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                {fr
                  ? "J’autorise une requête sur mon vrai bureau. L’agent peut lire, modifier et transmettre mes fichiers, utiliser mes comptes et exécuter des commandes."
                  : "I allow one request on my real desktop. The agent can read, change and send files, use signed-in accounts and run commands."}
              </label>
            )}
            <Button
              disabled={!target || (desktop && !confirmed)}
              onClick={() =>
                update({
                  action: "grant",
                  plugin: owner?.plugin ?? null,
                  revision: owner?.revision,
                  binding: model,
                  minutes,
                  confirmDesktop: confirmed,
                })
              }
            >
              {fr ? "Autoriser" : "Grant access"}
            </Button>
          </fieldset>
          {data.grants.map((g) => (
            <div
              key={g.id}
              style={{ borderTop: "1px solid currentColor", paddingBlock: 8 }}
            >
              <strong>
                {g.plugin ?? (fr ? "Clé externe" : "External key")}
              </strong>{" "}
              · {g.model} · {g.mode}
              <br />
              {g.calls} {fr ? "appels" : "calls"} · {g.tokens}{" "}
              {fr ? "jetons" : "tokens"} · {fr ? "Expiration" : "Expires"}{" "}
              {new Date(g.expires).toLocaleString()}
              <Button
                disabled={busy}
                onClick={() => update({ action: "revoke", id: g.id })}
              >
                {fr ? "Révoquer" : "Revoke"}
              </Button>
            </div>
          ))}
        </>
      )}
    </Paper>
  )
}
