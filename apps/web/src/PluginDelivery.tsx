import { useEffect, useState } from "react"
import type { useEventStream } from "./hooks"

type Card = {
  run: string
  id: string
  plugin: string
  input: string
  expires: number
  kind: "secret" | "vault" | "binding" | "appearance" | "provider" | "owner"
  outcome?: string
  pack?: string
  consumers?: string[]
  shared?: boolean
  needsSecret?: boolean
  replaceKey?: boolean
  usedBy?: string[]
  fields?: { id: string; label: string; secret?: boolean; required: boolean }[]
  target?: {
    baseUrl: string
    protocol: string
    command?: string[]
    image?: string
    needsKey: boolean
    active: boolean
    oauth: boolean
  }
}
type Progress = {
  plugin: string
  state: "syncing" | "work" | "pending" | "paused" | "blocked" | "uncertain" | "failed"
  code: string
  failures?: string[]
}
export function SetupProgress({ progress, fr }: { progress: Progress[]; fr: boolean }) {
  const labels = fr
    ? {
        work: "Configuration en cours",
        syncing: "Synchronisation en cours",
        pending: "En attente de votre réponse",
        paused: "Configuration en pause",
        blocked: "Configuration bloquée",
        uncertain: "Résultat à vérifier",
        failed: "Vérification échouée",
      }
    : {
        work: "Setting up",
        syncing: "Synchronizing",
        pending: "Waiting for your response",
        paused: "Setup paused",
        blocked: "Setup blocked",
        uncertain: "Result unconfirmed",
        failed: "Verification failed",
      }
  if (!progress.length) return null
  return (
    <div
      role="status"
      data-ob-ui-protected="true"
      style={{ maxHeight: "12vh", overflow: "auto", overflowWrap: "anywhere" }}
    >
      {progress.map((item) => (
        <div key={item.plugin}>
          <strong>{item.plugin}</strong> · {labels[item.state]}
          {item.failures?.length
            ? " · " + item.failures.join(", ")
            : ["work", "pending"].includes(item.state)
              ? ""
              : " · " + item.code.replaceAll("_", " ")}
        </div>
      ))}
    </div>
  )
}
type Login = { url: string; code?: string; state: string }
const endpoint = "/api/plugins/configuration"
const headers = { "x-open-bot-setup": "1", "content-type": "application/json" }
export function PluginDelivery({
  fr,
  sessionId,
  subscribe,
  reconnects,
}: {
  fr: boolean
  sessionId: string
  subscribe: ReturnType<typeof useEventStream>["subscribe"]
  reconnects: number
}) {
  const [progress, setProgress] = useState<Progress[]>([])
  const [card, setCard] = useState<Card | null>(null)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let n = 0
    async function load() {
      const stamp = ++n
      try {
        const res = await fetch(endpoint + "?session=" + encodeURIComponent(sessionId), {
          headers,
          cache: "no-store",
          redirect: "error",
        })
        const data = res.ok ? await res.json() : null
        if (stamp === n) {
          setCard(data?.card ?? null)
          setProgress(data?.progress ?? [])
        }
      } catch {
        /* Only retry this read. A dropped response can follow a successful save. */
      }
    }
    void load()
    const visible = () => {
      if (!document.hidden) void load()
    }
    const off = subscribe((e) => {
      if (e.type === "plugins.changed") void load()
    })
    document.addEventListener("visibilitychange", visible)
    const timer = setInterval(visible, 30000)
    return () => {
      n++
      off()
      clearInterval(timer)
      document.removeEventListener("visibilitychange", visible)
    }
  }, [sessionId, subscribe, reconnects, revision])
  return (
    <>
      <SetupProgress progress={progress} fr={fr} />
      {card ? (
        <SetupCard
          key={card.id}
          fr={fr}
          card={card}
          sessionId={sessionId}
          done={() => {
            setCard(null)
            refresh((v) => v + 1)
          }}
        />
      ) : null}
    </>
  )
}

export function SetupCard({
  card,
  sessionId,
  fr,
  done,
}: {
  card: Card
  sessionId: string
  fr: boolean
  done: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [login, setLogin] = useState<Login>()
  const [error, setError] = useState(false)
  const t = card.target
  const needsSecret =
    (["secret", "vault", "binding"].includes(card.kind) && card.needsSecret !== false) ||
    !!(t && !t.active && !t.oauth && t.needsKey)
  useEffect(() => {
    const timer = setTimeout(done, Math.max(1, card.expires - Date.now()))
    return () => clearTimeout(timer)
  }, [card.expires, done])
  async function answer(form: HTMLFormElement, approve: boolean) {
    if (busy || Date.now() >= card.expires || !window.isSecureContext || window.top !== window.self)
      return
    const data = new FormData(form)
    setBusy(true)
    setError(false)
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        redirect: "error",
        cache: "no-store",
        body: JSON.stringify({
          session: sessionId,
          id: card.id,
          run: card.run,
          approve,
          ...(approve
            ? {
                secret: data.get("private"),
                ...Object.fromEntries(
                  (card.fields ?? []).map((f) => [f.id, data.get("key-" + f.id)]),
                ),
                binding: data.get("binding"),
                destination: data.get("destination"),
                permissions: String(data.get("permissions") ?? "")
                  .split(",")
                  .map((k) => k.trim()),
                state: login?.state,
              }
            : {}),
        }),
      })
      if (!response.ok) throw Error()
      const result = await response.json()
      if (result.login) {
        setLogin(result.login)
        return
      }
      done()
    } catch {
      setError(true)
    } finally {
      form.reset()
      setBusy(false)
    }
  }
  if (!window.isSecureContext || window.top !== window.self)
    return (
      <div role="alert" data-ob-ui-protected="true">
        {fr
          ? "Ouvrez le tableau de bord sécurisé pour continuer."
          : "Open the secure dashboard to continue."}
      </div>
    )
  return (
    <form
      data-ob-ui-protected="true"
      autoComplete="off"
      onSubmit={(e) => e.preventDefault()}
      style={{
        padding: 12,
        border: "1px solid currentColor",
        borderRadius: 12,
        display: "grid",
        gap: 8,
        maxHeight: "40vh",
        overflow: "auto",
        overflowWrap: "anywhere",
      }}
    >
      <strong>
        {fr ? "Configuration privée" : "Private setup"} · {card.plugin} · {card.input}
      </strong>
      {card.kind === "owner" && (
        <div>
          {fr
            ? "Avez-vous observé ce résultat dans le module installé ?"
            : "Did you observe this result in the installed plugin?"}{" "}
          <q>{card.outcome}</q>
        </div>
      )}
      {card.kind === "appearance" && (
        <div>
          {fr
            ? "Appliquer cette apparence à votre compte ?"
            : "Apply this appearance to your account?"}{" "}
          {card.pack}
        </div>
      )}
      {card.consumers && (
        <div>
          {card.shared && (fr ? "Clé partagée. " : "Shared key. ")}
          {fr ? "Modules ayant accès à la clé" : "Plugins with access to this key"} ·{" "}
          {card.consumers.join(", ")}
        </div>
      )}
      {t && (
        <div>
          {fr
            ? "Autoriser et envoyer un test pouvant entraîner des frais"
            : "Authorize and send a test that may incur charges"}{" "}
          · {t.protocol} · {t.baseUrl} {t.image} {t.command && JSON.stringify(t.command)}
        </div>
      )}
      {login && (
        <div>
          <a href={login.url} target="_blank" rel="noreferrer">
            {fr ? "Se connecter" : "Sign in"}
          </a>{" "}
          {login.code}
        </div>
      )}
      {card.kind === "binding" && (
        <>
          <label>
            {fr ? "Identifiant" : "Binding ID"} <input name="binding" required />
          </label>
          <label>
            Destination <input name="destination" required />
          </label>
          <label>
            {fr ? "Droits séparés par des virgules" : "Comma-separated permissions"}{" "}
            <input name="permissions" required />
          </label>
        </>
      )}
      {card.usedBy?.length ? (
        <div>
          {fr ? "Autres services" : "Other services"} · {card.usedBy.join(", ")}
        </div>
      ) : null}
      {card.fields?.map((f) => (
        <label key={f.id}>
          {f.label}{" "}
          <input
            name={"key-" + f.id}
            type={f.secret ? "password" : "text"}
            autoComplete="off"
            maxLength={4096}
            required={f.required}
          />
        </label>
      ))}
      {card.replaceKey && t?.active && t.needsKey && !t.oauth && (
        <label>
          {fr ? "Nouvelle clé facultative" : "Replacement key (optional)"}{" "}
          <input name="private" type="password" autoComplete="new-password" maxLength={4096} />
        </label>
      )}
      {needsSecret && (
        <label>
          {fr ? "Clé privée du module" : "Private plugin credential"}{" "}
          <input
            name="private"
            type="password"
            autoComplete="new-password"
            maxLength={card.kind === "secret" ? 2000 : 4096}
            required
          />
        </label>
      )}
      {error && (
        <div role="alert">
          {fr
            ? "Résultat incertain. Vérifiez l’état avant de réessayer."
            : "Result unconfirmed. Check status before retrying."}
        </div>
      )}
      <div style={{ display: "flex", gap: 12 }}>
        <button
          type="button"
          disabled={busy}
          onClick={(e) => {
            const form = e.currentTarget.form
            if (e.isTrusted && form && form.reportValidity()) void answer(form, true)
          }}
        >
          {login ? (fr ? "Vérifier la connexion" : "Check sign-in") : fr ? "Confirmer" : "Confirm"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={(e) => {
            const form = e.currentTarget.form
            if (e.isTrusted && form) void answer(form, false)
          }}
        >
          {fr ? "Refuser" : "Decline"}
        </button>
      </div>
    </form>
  )
}
