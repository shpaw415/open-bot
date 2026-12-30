import Button from "@shpaw415/mui-lite/Button"
import Paper from "@shpaw415/mui-lite/Paper"
import { type ComponentProps, useEffect, useRef, useState } from "react"
import {
  CheckCircleIcon,
  ChevronDownIcon,
  KeyIcon,
  RefreshIcon,
  SecurityIcon,
  WalletIcon,
} from "./icons"
import "./connector-access.css"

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
type Receipt = { model: string; token?: string }
const endpoint = "/api/providers/grants"

function executionLabel(mode: string, fr: boolean) {
  switch (mode) {
    case "desktop":
      return fr ? "Bureau" : "Desktop"
    case "sandbox":
      return fr ? "Bac à sable" : "Sandbox"
    case "inference":
      return fr ? "Inférence" : "Inference"
    default:
      return mode
  }
}

function grantOptions(data: Access | undefined, consumer: string) {
  const owner = data?.consumers.find((c) => c.revision === consumer)
  if (!consumer) return { owner, models: data?.models ?? [] }
  // A removed or upgraded plugin must never default to an external key.
  if (!owner || !data) return { owner, models: [] }
  const models = data.models.filter((m) => {
    const scope =
      m.kind === "chat"
        ? "chat"
        : m.kind === "embedding"
          ? "embeddings"
          : "media"
    return (
      m.plugin !== owner.plugin &&
      owner.scopes.includes(scope) &&
      (m.execution === "inference" || owner.scopes.includes(m.execution))
    )
  })
  return { owner, models }
}

function GrantSelect({
  label,
  ...props
}: ComponentProps<"select"> & { label: string }) {
  return (
    <label className="ob-access-field">
      {label}
      <span>
        <select {...props} />
        <ChevronDownIcon width={20} height={20} />
      </span>
    </label>
  )
}

function GrantReceipt({
  fr,
  receipt,
  onHide,
}: {
  fr: boolean
  receipt: Receipt
  onHide: () => void
}) {
  const status = useRef<HTMLOutputElement>(null)
  useEffect(() => {
    // The submit button is now disabled. Reveal the one-time result above the
    // form unless the user has already moved focus elsewhere during the request.
    if (!status.current || document.activeElement !== document.body) return
    status.current.focus({ preventScroll: true })
    status.current.parentElement?.scrollIntoView({ block: "nearest" })
  }, [])

  return (
    <div className="ob-access-receipt">
      <output ref={status} tabIndex={-1}>
        <CheckCircleIcon width={18} height={18} />
        {fr ? "Accès accordé" : "Access granted"}
      </output>
      {receipt.token && (
        <p aria-live="polite">
          {fr
            ? "Copiez cette clé maintenant. Elle ne sera plus affichée."
            : "Copy this key now. It is shown only once."}
        </p>
      )}
      <dl>
        <dt>{fr ? "ID du modèle" : "Model ID"}</dt>
        <dd>
          <code dir="ltr">{receipt.model}</code>
        </dd>
        {receipt.token && (
          <>
            <dt>{fr ? "URL de base" : "Base URL"}</dt>
            <dd>
              <code dir="ltr">{location.origin}/api/ai/v1</code>
            </dd>
            <dt>{fr ? "Clé API" : "API key"}</dt>
            <dd>
              <code dir="ltr">{receipt.token}</code>
            </dd>
          </>
        )}
      </dl>
      {receipt.token && (
        <Button variant="outlined" size="small" onClick={onHide}>
          {fr ? "Masquer" : "Hide"}
        </Button>
      )}
    </div>
  )
}

export function ConnectorAccess({ fr }: { fr: boolean }) {
  const t = (en: string, french: string) => (fr ? french : en)
  const [data, setData] = useState<Access>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [consumer, setConsumer] = useState("")
  const [model, setModel] = useState("")
  const [minutes, setMinutes] = useState(15)
  const [confirmed, setConfirmed] = useState(false)
  const [receipt, setReceipt] = useState<Receipt>()
  const { owner, models } = grantOptions(data, consumer)
  const target = models.find((m) => m.binding === model)
  const desktop = target?.execution === "desktop"
  const missingPlugin = !!consumer && !owner
  const loadLabel = busy
    ? t("Loading…", "Chargement…")
    : data
      ? t("Refresh", "Actualiser")
      : t("Manage access", "Gérer les accès")
  const cost = t(
    "Requests may incur charges.",
    "Les requêtes peuvent être facturées.",
  )

  function chooseModel(binding: string) {
    setModel(binding)
    setConfirmed(false)
    setMinutes(15)
  }

  async function update(body?: object) {
    setError(false)
    setBusy(true)
    setReceipt(undefined)
    try {
      if (body) {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        if (!res.ok) throw Error()
        const result = await res.json()
        if (result.model)
          setReceipt({ model: result.model, token: result.token })
        chooseModel("")
      }
      const res = await fetch(endpoint, { cache: "no-store" })
      if (!res.ok) throw Error()
      const next: Access = await res.json()
      if (
        !body &&
        model &&
        !grantOptions(next, consumer).models.some((m) => m.binding === model)
      ) {
        chooseModel("")
      }
      setData(next)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Paper className="ob-access" elevation={0} element="section">
      <header>
        <span className="ob-access-icon">
          <KeyIcon />
        </span>
        <h2>{t("AI model access", "Accès aux modèles IA")}</h2>
        <p>
          {t(
            "Allow an external tool or plugin to use one model.",
            "Autorisez un outil externe ou une extension à utiliser un modèle.",
          )}
          {!data && ` ${cost}`}
        </p>
        <Button
          variant={data ? "outlined" : "contained"}
          color={data ? "secondary" : undefined}
          aria-label={loadLabel}
          aria-live="polite"
          title={loadLabel}
          disabled={busy}
          onClick={() => update()}
        >
          {data && <RefreshIcon width={18} height={18} />}
          <span>{loadLabel}</span>
        </Button>
      </header>

      {error && (
        <p role="alert">
          {receipt
            ? t(
                "Could not refresh the list of grants.",
                "Impossible d’actualiser la liste des accès.",
              )
            : t(
                "Access unavailable. Try again and check permissions.",
                "Accès indisponible. Réessayez et vérifiez les autorisations.",
              )}
        </p>
      )}
      {receipt && (
        <GrantReceipt
          fr={fr}
          receipt={receipt}
          onHide={() => setReceipt({ model: receipt.model })}
        />
      )}
      {data && (
        <>
          <fieldset disabled={busy}>
            <legend>{t("New grant", "Nouvel accès")}</legend>
            {data.desktopAvailable === false && (
              <p className="ob-access-notice">
                {t(
                  "Desktop catalog unavailable. Open the desktop and refresh.",
                  "Catalogue du bureau indisponible. Ouvrez le bureau et actualisez.",
                )}
              </p>
            )}
            <div className="ob-access-fields">
              <GrantSelect
                label="Application"
                value={consumer}
                onChange={(e) => {
                  setConsumer(e.target.value)
                  chooseModel("")
                }}
              >
                {missingPlugin && (
                  <option disabled value={consumer}>
                    {t("Plugin unavailable", "Extension indisponible")}
                  </option>
                )}
                <option value="">
                  {t("External tool (API key)", "Outil externe (clé API)")}
                </option>
                {data.consumers.map((c) => (
                  <option key={c.revision} value={c.revision}>
                    {c.plugin} · {c.scopes.join(", ")}
                  </option>
                ))}
              </GrantSelect>
              <GrantSelect
                label={t("Model", "Modèle")}
                value={model}
                disabled={!models.length}
                onChange={(e) => chooseModel(e.target.value)}
              >
                <option value="">
                  {models.length
                    ? t("Select a model", "Choisir un modèle")
                    : t("No models available", "Aucun modèle disponible")}
                </option>
                {models.map((m) => (
                  <option key={m.binding} value={m.binding}>
                    {m.id} · {executionLabel(m.execution, fr)}
                  </option>
                ))}
              </GrantSelect>
              <GrantSelect
                label={t("Duration", "Durée")}
                value={minutes}
                disabled={!models.length}
                onChange={(e) => setMinutes(Number(e.target.value))}
              >
                {(desktop ? [5, 15] : [5, 15, 60, 1440]).map((n) => (
                  <option key={n} value={n}>
                    {n < 60 ? `${n} min` : `${n / 60} h`}
                  </option>
                ))}
              </GrantSelect>
            </div>
            {!models.length && (
              <output>
                {missingPlugin
                  ? t(
                      "Choose an application again.",
                      "Sélectionnez à nouveau une application.",
                    )
                  : owner
                    ? t(
                        "No compatible models for this plugin. Choose another application.",
                        "Aucun modèle compatible avec cette extension. Choisissez une autre application.",
                      )
                    : t(
                        "Check your provider settings and refresh.",
                        "Vérifiez les paramètres des fournisseurs et actualisez.",
                      )}
              </output>
            )}
            {target && (
              <div className="ob-access-target">
                <strong dir="ltr">
                  {owner && `${owner.plugin} → `}
                  {target.id} · {executionLabel(target.execution, fr)}
                </strong>
                <p>
                  {t("Data destination", "Destination des données")} ·{" "}
                  <code dir="ltr">{target.destination}</code>
                </p>
              </div>
            )}
            {desktop && (
              <label className="ob-access-consent">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                {t(
                  "I allow one request on my real desktop. The agent can read, change and send files, use signed-in accounts and run commands.",
                  "J’autorise une requête sur mon vrai bureau. L’agent peut lire, modifier et transmettre mes fichiers, utiliser mes comptes et exécuter des commandes.",
                )}
              </label>
            )}
            <div className="ob-access-actions">
              <p>
                <WalletIcon width={17} height={17} />
                {cost}
              </p>
              <Button
                variant="contained"
                startIcon={<SecurityIcon width={18} height={18} />}
                disabled={busy || !target || (desktop && !confirmed)}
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
                {t("Grant access", "Autoriser")}
              </Button>
            </div>
          </fieldset>
          <CurrentGrants
            grants={data.grants}
            fr={fr}
            busy={busy}
            onRevoke={(id) => update({ action: "revoke", id })}
          />
        </>
      )}
    </Paper>
  )
}

function CurrentGrants({
  grants,
  fr,
  busy,
  onRevoke,
}: {
  grants: Access["grants"]
  fr: boolean
  busy: boolean
  onRevoke: (id: string) => void
}) {
  if (!grants.length) return null
  const revoke = fr ? "Révoquer" : "Revoke"
  const count = (value: number, unit: string) =>
    `${value} ${unit}${value === 1 ? "" : "s"}`
  return (
    <section className="ob-access-grants">
      <h3>{fr ? "Accès en cours" : "Current grants"}</h3>
      <ul>
        {grants.map((grant) => {
          const name = grant.plugin ?? (fr ? "Clé externe" : "External key")
          const expiry = new Date(grant.expires)
          return (
            <li key={grant.id}>
              <div>
                <strong>{name}</strong> · <bdi>{grant.model}</bdi> ·{" "}
                {executionLabel(grant.mode, fr)}
                <p>
                  {count(grant.calls, fr ? "appel" : "call")} ·{" "}
                  {count(grant.tokens, fr ? "jeton" : "token")} ·{" "}
                  {fr ? "Expiration" : "Expires"}{" "}
                  <time dateTime={expiry.toISOString()}>
                    {expiry.toLocaleString(fr ? "fr-CA" : "en-US")}
                  </time>
                </p>
              </div>
              <Button
                variant="text"
                color="error"
                aria-label={`${revoke} · ${name} · ${grant.model}`}
                disabled={busy}
                onClick={() => onRevoke(grant.id)}
              >
                {revoke}
              </Button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
