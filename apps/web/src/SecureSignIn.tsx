import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import { useCallback, useEffect, useId, useRef, useState } from "react"
import type { Question } from "./AgentQuestions"
import { LockIcon, ScheduleIcon } from "./icons"
import "./secure-sign-in.css"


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
  const { tr } = useDashboardText()
  const liveText = useDashboardTextRef()
  const messages: Record<string, string> = {
    denied:
      tr("Connexion refusée. Aucun rapport partagé. Fermez cette demande avant de recommencer."),
    rejected:
      tr("Le site a refusé ces identifiants. Vérifiez les deux champs avant de réessayer."),
    invalidCode: tr("Code refusé ou expiré. Saisissez un nouveau code."),
    locked:
      tr("Le site a suspendu la connexion. Attendez ou récupérez votre compte sur le site."),
    limited:
      tr("Limite atteinte. Attendez 15 minutes avant de demander une nouvelle connexion."),
    busy: tr("Une autre connexion est en cours pour ce site. Vérifiez son état dans un instant."),
    otherDevice:
      tr("Continuez dans le navigateur où vous avez commencé la connexion."),
    interrupted:
      tr("Session privée interrompue. Annulez puis demandez une nouvelle connexion."),
    unknown:
      tr("Connexion non confirmée. Aucun nouvel essai automatique. Annulez et vérifiez votre compte sur le site."),
    offline:
      tr("Réponse indisponible. Vérifiez l’état de la demande avant de continuer."),
    forbidden:
      tr("Ouvrez le tableau de bord à son adresse HTTPS officielle et reconnectez-vous."),
    stale: tr("Cette demande a changé. Vérifiez son état avant de continuer."),
    invalid:
      tr("Format incorrect. Vérifiez l’état de la demande et corrigez les champs."),
  }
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
              ? liveText.current.tr("Connexion vérifiée. Rapport obtenu. Consultez la reprise dans l’historique des demandes.")
              : result.state === "cancelled"
                ? liveText.current.tr("Demande annulée. Aucun rapport partagé.")
                : liveText.current.tr("Demande terminée ou expirée. Consultez l’historique des demandes."),
          )
        if (seq !== sequence.current) return
        setStatus(result.state ? result : { state: "offline" })
      } catch {
        if (seq === sequence.current) setStatus({ state: "offline" })
      }
    },
    [item.id, liveText],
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
  const deadline = new Date(expires).toLocaleTimeString(tr.locale, {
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
          {tr("Connexion ponctuelle")}
        </span>
        {state !== "denied" && (
          <time
            dateTime={new Date(expires).toISOString()}
            title={tr("Expire à {0}", deadline)}
          >
            <ScheduleIcon width={15} height={15} />
            {!expired && tr("Expire dans ")}
            {expired
              ? tr("Expirée")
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
          {tr("Lecture seule · Résultat partagé une fois avec l’agent et conservé dans « ")}<bdi>{item.label}</bdi>{tr(" » et l’historique des demandes.")}
        </div>
      </div>
      {expired ? (
        <p role="alert">
          {tr("Délai écoulé. Fermez cette demande puis demandez une nouvelle connexion dans le fil.")}
        </p>
      ) : later ? (
        <output>
          {tr("Le délai continue. Reprenez cette demande avant ")}{deadline}{tr(" dans « À traiter ».")}
        </output>
      ) : (
        <>
          {waiting && (
            <output className="ob-private-approval">
              <strong>
                {status.channel === "email"
                  ? tr("Consultez vos courriels")
                  : tr("Ouvrez votre application")}
              </strong>
              <span>
                {status.channel === "email"
                  ? tr("Ouvrez le lien de confirmation dans le courriel du site.")
                  : tr("Approuvez la demande de connexion dans l’application du site.")}{" "}
                {tr("Aucun code à saisir ici.")}
              </span>
              <span>
                {tr("Open-bot attend la confirmation du site jusqu’à ")}{deadline}{tr(". Vous pouvez quitter cette vue : la tâche reprendra automatiquement après vérification.")}</span>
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
                ? tr("Vérification auprès du site…")
                : state === "loading"
                  ? tr("Ouverture de la demande…")
                  : tr("Annulation…")}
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
                  {tr("Utilisez le code fourni par le site ou votre application d’authentification.")}
                </p>
              ) : (
                <label>
                  {tr("Adresse courriel ou identifiant")}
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
                {otp ? tr("Code de vérification") : tr("Mot de passe")}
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
                {tr("Open-bot transmet vos identifiants au site sans les enregistrer ni les montrer à l’agent.")}
              </p>
              <button type="submit">
                {otp
                  ? tr("Vérifier le code et partager")
                  : state === "rejected"
                    ? tr("Vérifier et partager")
                    : tr("Se connecter et partager")}
              </button>
            </form>
          )}
          {site.recovery && !otp && !waiting && state !== "denied" && (
            <a href={site.recovery} target="_blank" rel="noopener noreferrer">
              {tr("Mot de passe oublié ? ↗")}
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
            {tr("Ouvrir le fil")}
          </button>
        )}
        <button
          type="button"
          disabled={state === "cancelling"}
          onClick={() => void send("cancel")}
        >
          {expired || state === "denied"
            ? tr("Fermer la demande")
            : tr("Annuler la demande")}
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
              {later ? tr("Reprendre") : tr("Vérifier l’état")}
            </button>
          ) : (
            <button type="button" onClick={() => setLater(true)}>
              {tr("Plus tard")}
            </button>
          ))}
      </footer>
    </article>
  )
}
