import { useCallback, useEffect, useId, useRef, useState } from "react"
import type { Question } from "./AgentQuestions"
import { LockIcon, ScheduleIcon } from "./icons"
import "./secure-sign-in.css"

const messages: Record<string, string> = {
  denied:
    "Connexion refusée. Aucun rapport partagé. Fermez cette demande avant de recommencer.",
  rejected:
    "Le site a refusé ces identifiants. Vérifiez les deux champs avant de réessayer.",
  invalidCode: "Code refusé ou expiré. Saisissez un nouveau code.",
  locked:
    "Le site a suspendu la connexion. Attendez ou récupérez votre compte sur le site.",
  limited:
    "Limite atteinte. Attendez 15 minutes avant de demander une nouvelle connexion.",
  busy: "Une autre connexion est en cours pour ce site. Vérifiez son état dans un instant.",
  otherDevice:
    "Continuez dans le navigateur où vous avez commencé la connexion.",
  interrupted:
    "Session privée interrompue. Annulez puis demandez une nouvelle connexion.",
  unknown:
    "Connexion non confirmée. Aucun nouvel essai automatique. Annulez et vérifiez votre compte sur le site.",
  offline:
    "Réponse indisponible. Vérifiez l’état de la demande avant de continuer.",
  forbidden:
    "Ouvrez le tableau de bord à son adresse HTTPS officielle et reconnectez-vous.",
  stale: "Cette demande a changé. Vérifiez son état avant de continuer.",
  invalid:
    "Format incorrect. Vérifiez l’état de la demande et corrigez les champs.",
}

type Status = {
  state: string
  revision?: string
  expiresAt?: number
  channel?: "app" | "email"
}
export function SecureSignIn({
  item,
  site,
  answered,
  onOpenThread,
}: {
  item: Question
  site: NonNullable<Question["spec"]["signIn"]>
  answered: (id: string, receipt?: string) => void
  onOpenThread?: (id: string) => void
}) {
  const title = useId()
  const [status, setStatus] = useState<Status>({ state: "loading" })
  const [now, setNow] = useState(Date.now)
  const [later, setLater] = useState(false)
  const sequence = useRef(0)
  const username = useRef<HTMLInputElement>(null)
  const secret = useRef<HTMLInputElement>(null)
  const done = useRef(answered)
  done.current = answered
  const { state, revision } = status
  const expires = status.expiresAt ?? item.expiresAt
  const left = Math.ceil((expires - now) / 1000)
  const otp = state === "code" || state === "invalidCode"
  const waiting = state === "approval"
  const expired = left <= 0
  const canEnter =
    !expired && !!revision && (otp || state === "ready" || state === "rejected")
  const send = useCallback(
    async (
      action: "status" | "cancel" | "verify",
      fields?: Record<string, string>,
    ) => {
      const seq = ++sequence.current
      if (action !== "status")
        setStatus((s) => ({
          expiresAt: s.expiresAt,
          state: action === "cancel" ? "cancelling" : "checking",
        }))
      try {
        if (!window.isSecureContext || window.top !== window) {
          setStatus({ state: "forbidden" })
          return
        }
        const res = await fetch(`/api/questions/${item.id}/sign-in`, {
          method: "POST",
          mode: "same-origin",
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          referrerPolicy: "origin",
          headers: {
            "content-type": "application/json",
            "x-open-bot-sign-in": "1",
          },
          body: JSON.stringify({ action, ...fields }),
          signal: AbortSignal.timeout(40000),
        })
        const result = (await res.json()) as Status
        // A late, generic "gone" (e.g. verification aborted by Cancel)
        // must not replace the definitive receipt issued by the winning POST.
        if (result.state === "gone" && seq !== sequence.current) return
        if (["verified", "gone", "cancelled"].includes(result.state))
          return done.current(
            item.id,
            result.state === "verified"
              ? "Connexion vérifiée. Rapport obtenu. Consultez la reprise dans l’historique des demandes."
              : result.state === "cancelled"
                ? "Demande annulée. Aucun rapport partagé."
                : "Demande terminée ou expirée. Consultez l’historique des demandes.",
          )
        if (seq !== sequence.current) return
        setStatus(result.state ? result : { state: "offline" })
      } catch {
        if (seq === sequence.current) setStatus({ state: "offline" })
      }
    },
    [item.id],
  )
  useEffect(() => {
    void send("status")
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      clearInterval(tick)
      sequence.current++
    }
  }, [send])
  useEffect(() => {
    if (
      (status.state === "checking" || waiting) &&
      status.revision &&
      !expired
    ) {
      const timer = setTimeout(() => void send("status"), waiting ? 5000 : 1500)
      return () => clearTimeout(timer)
    }
  }, [expired, send, status, waiting])
  useEffect(() => {
    if (!later && canEnter && (otp || state === "rejected"))
      (otp ? secret : username).current?.focus({ preventScroll: true })
  }, [state, otp, canEnter, later])
  const deadline = new Date(expires).toLocaleTimeString("fr-CA", {
    hour: "2-digit",
    minute: "2-digit",
  })
  return (
    <article
      className="ob-question ob-private"
      aria-labelledby={title}
      data-ob-ui-protected="true"
    >
      <div className="ob-private-top">
        <span>
          <LockIcon width={17} height={17} />
          Connexion ponctuelle
        </span>
        {state !== "denied" && (
          <time
            dateTime={new Date(expires).toISOString()}
            title={`Expire à ${deadline}`}
          >
            <ScheduleIcon width={15} height={15} />
            {!expired && "Expire dans "}
            {expired
              ? "Expirée"
              : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`}
          </time>
        )}
      </div>
      <h3 id={title} dir="ltr">
        <span>https://</span>
        <wbr />
        {site.origin.slice(8)}
      </h3>
      <div className="ob-private-scope">
        <strong>{site.report}</strong>
        <div>
          Lecture seule · Résultat partagé une fois avec l’agent et conservé
          dans « <bdi>{item.label}</bdi> » et l’historique des demandes.
        </div>
      </div>
      {expired ? (
        <p role="alert">
          Délai écoulé. Fermez cette demande puis demandez une nouvelle
          connexion dans le fil.
        </p>
      ) : later ? (
        <output>
          Le délai continue. Reprenez cette demande avant {deadline} dans « À
          traiter ».
        </output>
      ) : (
        <>
          {waiting && (
            <output className="ob-private-approval">
              <strong>
                {status.channel === "email"
                  ? "Consultez vos courriels"
                  : "Ouvrez votre application"}
              </strong>
              <span>
                {status.channel === "email"
                  ? "Ouvrez le lien de confirmation dans le courriel du site."
                  : "Approuvez la demande de connexion dans l’application du site."}{" "}
                Aucun code à saisir ici.
              </span>
              <span>
                Open-bot attend la confirmation du site jusqu’à {deadline}. Vous
                pouvez quitter cette vue : la tâche reprendra automatiquement
                après vérification.
              </span>
            </output>
          )}
          {messages[state] && (
            <p className="ob-private-error" role="alert">
              {messages[state]}
            </p>
          )}
          {["loading", "checking", "cancelling"].includes(state) && (
            <output>
              {state === "checking"
                ? "Vérification auprès du site…"
                : state === "loading"
                  ? "Ouverture de la demande…"
                  : "Annulation…"}
            </output>
          )}
          {canEnter && (
            <form
              method="post"
              autoComplete="off"
              onSubmit={(e) => {
                e.preventDefault()
                const field = secret.current
                if (!revision || !field?.value || Date.now() >= expires) return
                const value = field.value
                field.value = ""
                void send(
                  "verify",
                  otp
                    ? { revision, code: value.trim() }
                    : {
                        revision,
                        username: username.current?.value.trim() ?? "",
                        password: value,
                      },
                )
              }}
            >
              {otp ? (
                <p>
                  Utilisez le code fourni par le site ou votre application
                  d’authentification.
                </p>
              ) : (
                <label>
                  Adresse courriel ou identifiant
                  <input
                    required
                    pattern=".*\S.*"
                    maxLength={254}
                    ref={username}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </label>
              )}
              <label>
                {otp ? "Code de vérification" : "Mot de passe"}
                <input
                  key={otp ? "otp" : "password"}
                  type="password"
                  ref={secret}
                  required
                  maxLength={otp ? 16 : 1024}
                  pattern={otp ? "[a-zA-Z0-9\\-]{4,16}" : undefined}
                  autoComplete={otp ? "one-time-code" : "off"}
                  aria-invalid={state === "invalidCode" || undefined}
                />
              </label>
              <p className="ob-private-note">
                Open-bot transmet vos identifiants au site sans les enregistrer
                ni les montrer à l’agent.
              </p>
              <button type="submit">
                {otp
                  ? "Vérifier le code et partager"
                  : state === "rejected"
                    ? "Vérifier et partager"
                    : "Se connecter et partager"}
              </button>
            </form>
          )}
          {site.recovery && !otp && !waiting && state !== "denied" && (
            <a href={site.recovery} target="_blank" rel="noopener noreferrer">
              Mot de passe oublié ? ↗
            </a>
          )}
        </>
      )}
      <footer>
        {onOpenThread && (
          <button
            type="button"
            onClick={() => onOpenThread(item.coordinator ?? item.threadId)}
          >
            Ouvrir le fil
          </button>
        )}
        <button
          type="button"
          disabled={state === "cancelling"}
          onClick={() => void send("cancel")}
        >
          {expired || state === "denied"
            ? "Fermer la demande"
            : "Annuler la demande"}
        </button>
        {!expired &&
          !["checking", "cancelling", "loading", "approval", "denied"].includes(
            state,
          ) &&
          (later ||
          ["offline", "busy", "stale", "invalid", "otherDevice"].includes(
            state,
          ) ? (
            <button
              type="button"
              onClick={() => {
                setLater(false)
                void send("status")
              }}
            >
              {later ? "Reprendre" : "Vérifier l’état"}
            </button>
          ) : (
            <button type="button" onClick={() => setLater(true)}>
              Plus tard
            </button>
          ))}
      </footer>
    </article>
  )
}
