import { useDashboardText } from "./dashboard-language"
import { useCallback, useEffect, useRef, useState } from "react"
import { chromeProfilesUrl } from "./chrome-profiles"
import type { Question } from "./AgentQuestions"
import { useOverlayA11y } from "./dialog-a11y"
import { LockIcon } from "./icons"
import { PrivateWebsiteCard, reasonText } from "./PrivateWebsiteCard"
import "./secure-sign-in.css"

export type WebsiteResult = {
  privateLogin?: boolean
  path?: string
  siteName?: string
  attemptsUsed?: number
  reason?: string
  canManual?: boolean
  readOnly?: boolean
  manual?: boolean
  identity?: string
  ticket?: string
  state: string
  error?: string
  loginPath?: string
  aiLogin?: { origins: string[] }
  fields?: "username" | "credentials"
  stage?: "username" | "credentials" | "password" | "code"
  recipient?: string
  identifier?:
    | "email"
    | "phone"
    | "username"
    | "email_or_phone"
    | "email_or_username"
  revision?: string
  image?: string
  saved?: boolean
  canSave?: boolean
  submitted?: boolean
  siteError?: string
  watching?: boolean
  hint?: string
  canBack?: boolean
  sites?: { origin: string; revision: string }[]
  sessions?: {
    origin: string
    id: string
    expires: number
    resumed?: boolean
  }[]
}
type Result = WebsiteResult

async function request(
  id: string,
  body: Record<string, unknown>,
  desktop = false,
  manageProfile = false,
): Promise<Result> {
  if (!window.isSecureContext || window.top !== window)
    return { state: "forbidden" }
  try {
    const response = await fetch(
      manageProfile
        ? `${chromeProfilesUrl}/${encodeURIComponent(id)}/website`
        : id
          ? `/api/questions/${id}/website`
          : "/api/questions/websites",
      {
        method: "POST",
        credentials: "same-origin",
        mode: "same-origin",
        redirect: "error",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-open-bot-sign-in": "1",
          "x-open-bot-website-viewer": "1",
          ...(desktop && { "x-open-bot-desktop-login": "1" }),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(26000),
      },
    )
    const result = await response.json()
    if (result?.state) return result
  } catch {}
  return { state: "offline" }
}

// Keep simultaneous cards in chat and Request Center aligned without persisting owner data.
const updates = new Set<(id: string, action: string, result?: Result) => void>()
type Pending = { action: string; response: Promise<Result | undefined> }
const inflight = new Map<string, Pending>()
const accessUpdates = new Set<() => void>()
const clock = (seconds: number) =>
  Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")

export type WebsiteLoginProps = {
  manageProfile?: boolean
  item: Question
  answered: (id: string, receipt?: string) => void
  en?: boolean
}

export function useWebsiteRequest({
  item,
  answered,
  manageProfile = false,
  en = false,
}: WebsiteLoginProps) {
  const desktop = !!item.spec.signIn?.desktop
  const key = manageProfile ? "profile:" + item.id : item.id
  const t = useCallback(
    (fr: string, english: string) => (en ? english : fr),
    [en],
  )
  const [result, setResult] = useState<Result>({ state: "loading" })
  const [busy, setBusy] = useState("")
  const [now, setNow] = useState(Date.now)
  const sending = useRef(false)
  const poll = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const done = useRef(answered)
  const interacted = useRef(false)
  done.current = answered
  const left = Math.max(0, Math.ceil((item.expiresAt - now) / 1000))
  const live = left > 0
  const send = useCallback(
    async (
      action: string,
      revision?: string,
      data?: Record<string, unknown>,
    ) => {
      // A visibility change and a viewer reconnect can ask for status at
      // once. Share that read, never an action or a one-use viewer ticket.
      const current = inflight.get(key)
      if (current && action !== "cancel") {
        if (desktop && current.action === "status" && action === "status")
          return current.response
        // A sibling card may have started a read while the owner was
        // waiting for the final frame. The explicit, revision-bound commit
        // takes its place. Its late read cannot overwrite the outcome.
        if (!desktop || action !== "commit" || current.action !== "status")
          return
      }
      if (!["observe", "status"].includes(action)) interacted.current = true
      // The desktop card submits a viewer receipt, never website field values.
      const body = !desktop
        ? { action, revision, ...data }
        : action === "open" && !manageProfile && data?.profileId
          ? {
              action,
              profileId: data.profileId,
              profileGeneration: data.profileGeneration,
              profileRevision: data.profileRevision,
              profileLabel: data.profileLabel,
            }
          : action === "commit"
            ? { action, revision, epoch: data?.epoch, sequence: data?.sequence }
            : [
                  "retry",
                  "refresh",
                  "review",
                  "back",
                  "finish",
                  "stay",
                  "once",
                  "enterEmail",
                  "openLogin",
                  "chooseEmail",
                  "sendCode",
                ].includes(action)
              ? { action, revision }
              : { action }
      const op: Pending = {
        action,
        response: request(item.id, body, desktop, manageProfile).then((next) =>
          inflight.get(key) === op ? next : undefined,
        ),
      }
      inflight.set(key, op)
      for (const receive of updates) receive(key, action)
      const next = await op.response
      if (!next || inflight.get(key) !== op) return
      inflight.delete(key)
      for (const receive of updates) receive(key, action, next)
      if (desktop) {
        if (["cancelled", "completed", "gone"].includes(next.state))
          done.current(
            item.id,
            next.state === "completed"
              ? t("Connexion réussie.", "Connected.")
              : undefined,
          )
        return next
      }
      if (next.privateLogin && next.state === "stopped") {
        const site = next.siteName || item.spec.signIn?.origin || "Chrome"
        const reason = reasonText(next, site, en)
        done.current(
          item.id,
          [
            reason,
            t(
              "L’agent n’a pas accès à votre compte.",
              "The agent has no access to your account.",
            ),
          ]
            .filter(Boolean)
            .join(" "),
        )
        return
      }
      if (["cancelled", "shared", "gone"].includes(next.state)) {
        for (const sync of accessUpdates) sync()
        done.current(
          item.id,
          next.state === "shared"
            ? en
              ? "Access granted. You can stop it in the conversation."
              : "Accès autorisé. Vous pouvez l’arrêter dans la conversation."
            : undefined,
        )
        return
      }
    },
    [key, item.id, item.spec.signIn?.origin, en, desktop, manageProfile, t],
  )
  useEffect(() => {
    const sync = () => {
      if (!document.hidden) void send("status")
    }
    const receive = (id: string, action: string, next?: Result) => {
      if (id !== key) return
      // Both surfaces may have scheduled the same status check. Stop the
      // second timer now, even if the first reply beats React's cleanup.
      clearTimeout(poll.current)
      sending.current = !next
      setBusy(next ? "" : action)
      if (next)
        setResult((prior) => {
          // Once a request has selected the protected viewer, an interrupted
          // response must never bring back the legacy dashboard form.
          if (!prior.privateLogin || next.privateLogin) return next
          return {
            privateLogin: true,
            state: [
              "offline",
              "busy",
              "stale",
              "forbidden",
              "otherDevice",
              "interrupted",
            ].includes(next.state)
              ? next.state
              : "interrupted",
          }
        })
    }
    updates.add(receive)
    const current = inflight.get(key)
    if (current) receive(key, current.action)
    else sync()
    const tick = setInterval(() => setNow(Date.now()), 1000)
    document.addEventListener("visibilitychange", sync)
    return () => {
      sending.current = false
      clearInterval(tick)
      document.removeEventListener("visibilitychange", sync)
      updates.delete(receive)
    }
  }, [send, key])
  useEffect(() => {
    if (!desktop || !live || result.state !== "offline") return
    const online = () => {
      if (!document.hidden) void send("status")
    }
    window.addEventListener("online", online)
    return () => window.removeEventListener("online", online)
  }, [desktop, live, result.state, send])
  useEffect(() => {
    if (busy || !live || document.hidden) return
    const { state, revision } = result
    const observe =
      !desktop &&
      (state === "device" || state === "checking" || result.watching)
    const recover =
      ["busy", "stale", "offline", "loading"].includes(state) ||
      (desktop &&
        (state === "opening" ||
          state === "checking" ||
          (state === "guided" && result.error === "stale")))
    if (!observe && !recover) return
    poll.current = setTimeout(
      () => {
        if (!document.hidden)
          void send(observe ? "observe" : "status", revision)
      },
      state === "device" || result.reason === "slow"
        ? 2500
        : state === "offline"
          ? 3000
          : 850,
    )
    return () => clearTimeout(poll.current)
  }, [result, busy, send, live, desktop])
  return {
    result,
    busy,
    send,
    sending,
    interacted,
    left,
    live,
    time: clock(left),
    recover: async () => {
      if (!desktop || !live || !result.revision) return false
      const next = await send("status")
      return (
        next?.state === "guided" &&
        next.revision === result.revision &&
        next.stage === result.stage &&
        next.attemptsUsed === result.attemptsUsed &&
        next.error !== "stale"
      )
    },
    attach: () =>
      request(
        item.id,
        { action: "attach", revision: result.revision, en },
        desktop,
        manageProfile,
      ),
  }
}

export function WebsiteLogin(props: WebsiteLoginProps) {
  const { item, en = false } = props
  const t = (fr: string, english: string) => (en ? english : fr)
  const { result, busy, send, sending, interacted, left, live, attach } =
    useWebsiteRequest(props)
  const { state, revision, saved, image } = result
  const heading = useRef<HTMLHeadingElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const [cursor, setCursor] = useState<{ x: number; y: number }>()
  const [expanded, setExpanded] = useState(false)
  const closeView = useCallback(() => {
    dialog.current?.close()
    setExpanded(false)
  }, [])
  const [otherAccount, setOtherAccount] = useState(false)
  // A rejected saved login always starts with a blank form. Choose it again
  // explicitly for this revision only, even after a reload or lost reply.
  const [savedRetry, setSavedRetry] = useState<string>()
  const [zoom, setZoom] = useState(false)
  useOverlayA11y(expanded && live, closeView, dialog)
  useEffect(() => {
    const view = dialog.current
    if (state !== "inspect") closeView()
    const foreground =
      heading.current &&
      !heading.current.closest("[aria-hidden=true],[inert]") &&
      (!document.querySelector("[role=dialog]") ||
        heading.current.closest("[role=dialog]"))
    if (interacted.current && foreground && !document.hidden) {
      if (state === "inspect" && view && !view.open) {
        setExpanded(true)
        view.showModal()
      } else if (!document.querySelector("dialog[open]"))
        heading.current?.focus({ preventScroll: true })
    }
    setCursor(undefined)
    setZoom(false)
  }, [state, closeView, interacted])
  const run = (action: string, data?: Record<string, unknown>) =>
    void send(action, revision, data)
  const inspect = state === "inspect"
  const review = state === "review"
  const retry = state === "rejected"
  const entry = state === "ready" || retry
  const firstLogin =
    entry && (!saved || (retry ? savedRetry !== revision : otherAccount))
  const selectAccount = (manual: boolean) => {
    interacted.current = true
    if (retry) setSavedRetry(manual ? undefined : revision)
    else setOtherAccount(manual)
  }
  const form = ["username", "password", "credentials", "code"].includes(state)
  useEffect(() => {
    if (!(form || firstLogin) || !interacted.current || busy || document.hidden)
      return
    const article = heading.current?.closest("article")
    if (article && !article.closest("[inert],[aria-hidden=true]"))
      article
        .querySelector<HTMLInputElement>("form input:not([type=checkbox])")
        ?.focus({ preventScroll: true })
  }, [form, firstLogin, busy, interacted])
  if (result.privateLogin)
    return (
      <PrivateWebsiteCard
        item={item}
        en={en}
        result={result}
        time={live ? clock(left) : ""}
        busy={busy}
        interacted={interacted.current}
        run={run}
        attach={attach}
      />
    )
  const stage = entry ? result.fields : state
  const identifier =
    result.identifier === "email"
      ? t("Courriel", "Email")
      : result.identifier === "phone"
        ? t("Téléphone", "Phone")
        : result.identifier === "email_or_phone"
          ? t("Courriel ou téléphone", "Email or phone")
          : t("Courriel ou identifiant", "Email or username")
  const progress = review
    ? t("Vérifier le compte", "Review account")
    : stage === "code" || stage === "device"
      ? t("Vérification", "Verification")
      : t("Connexion", "Sign in")
  const titles: Record<string, string> = {
    ready: firstLogin
      ? stage === "username"
        ? t("Entrez votre identifiant", "Enter your username")
        : t("Entrez vos identifiants", "Enter your credentials")
      : t("Connexion au site", "Sign in to this site"),
    username: t("Entrez votre identifiant", "Enter your username"),
    password: t("Entrez votre mot de passe", "Enter your password"),
    credentials: t("Entrez vos identifiants", "Enter your credentials"),
    code: t("Entrez le code de vérification", "Enter the verification code"),
    device: t("Confirmez sur votre appareil", "Approve on your device"),
    review: t(
      "Connexion réussie. Est-ce le bon compte ?",
      "Signed in. Is this the right account?",
    ),
    inspect: t("Vérifiez le site en privé", "Check the site privately"),
    rejected: t(
      "Connexion non confirmée. Réessayez.",
      "Sign-in couldn’t be confirmed. Try again.",
    ),
    unsupported: t("Connexion non prise en charge", "Unsupported sign-in"),
    interrupted: t("Connexion interrompue", "Sign-in interrupted"),
    otherDevice: t(
      "Continuez sur l’appareil d’origine.",
      "Continue on the original device.",
    ),
    forbidden: t(
      "Ouvrez le tableau de bord sécurisé.",
      "Open the secure dashboard.",
    ),
    offline: t("Rétablissement de la connexion…", "Reconnecting…"),
    checking: t("Vérification de la connexion…", "Checking sign-in…"),
  }
  const errors: Record<string, string> = {
    limited: t(
      "Trop de tentatives. Attendez 15 minutes.",
      "Too many attempts. Wait 15 minutes.",
    ),
    occupied: t(
      "Fermez la session déjà ouverte dans le coffre.",
      "Close the existing session in the vault.",
    ),
    changed: t(
      "La page a changé. Vérifiez à nouveau le compte.",
      "The page changed. Review the account again.",
    ),
    invalid: t("Vérifiez les champs.", "Check your entries."),
    refused: t(
      "Choisissez un lien ou un bouton du site.",
      "Choose a link or button on the page.",
    ),
    codePending: t(
      "Le site affiche toujours le champ du code.",
      "The site still shows the code field.",
    ),
  }
  const primary = (
    label: string,
    action: string,
    data?: Record<string, unknown>,
  ) => (
    <button type="submit" onClick={() => run(action, data)}>
      {label}
    </button>
  )
  const guide = !result.submitted
    ? t(
        "Ouvrez la page de connexion du site. Saisissez vos identifiants uniquement dans le formulaire privé du tableau de bord.",
        "Open the site’s sign-in page. Enter your credentials only in the dashboard’s private form.",
      )
    : t(
        "Ouvrez le menu du compte puis le profil pour vérifier votre identité. Si vous avez un doute, annulez.",
        "Open the account menu and your profile to check your identity. Cancel if unsure.",
      )
  const address = (
    <bdi dir="ltr">
      {item.spec.signIn?.origin}
      {entry && <span>{result.loginPath}</span>}
    </bdi>
  )
  const cancel = (
    <button
      type="button"
      disabled={busy === "cancel"}
      onClick={() => run("cancel")}
    >
      {t("Annuler la demande", "Cancel request")}
    </button>
  )
  return (
    <article
      className="ob-question ob-private ob-web-login"
      data-ob-ui-protected="true"
    >
      <div className="ob-private-top">
        <span>
          <LockIcon width={17} height={17} />
          {t("Chrome privé", "Private Chrome")}
        </span>
        <span>{progress}</span>
        <time>{clock(left)}</time>
      </div>
      <div>
        <h3>{address}</h3>
        {result.recipient && result.recipient !== item.spec.signIn?.origin && (
          <p>
            {t("Connexion sur", "Sign in at")}{" "}
            <bdi dir="ltr">{result.recipient}</bdi>
          </p>
        )}
        <small>{item.label}</small>
      </div>
      {!left ? (
        <p role="alert">
          {t("Cette demande a expiré.", "This request expired.")}
        </p>
      ) : (
        <>
          <h3 ref={heading} tabIndex={-1} aria-live="polite">
            {busy && !["scroll", "click", "status", "observe"].includes(busy)
              ? t("Connexion en cours…", "Working…")
              : (titles[state] ?? t("Chargement…", "Loading…"))}
          </h3>
          {result.siteError && (
            <p role="alert" className="ob-private-error">
              <strong>{t("Message du site", "Message from the site")}</strong>
              <br />
              <bdi>{result.siteError}</bdi>
            </p>
          )}
          {result.error && (
            <p role="alert" className="ob-private-error">
              {errors[result.error]}
            </p>
          )}
          <fieldset disabled={!!busy}>
            {entry && (
              <>
                <p>
                  {t(
                    "L’agent attend. Vous vérifierez le compte avant de lui donner accès.",
                    "The agent is waiting. You’ll check the account before granting access.",
                  )}
                </p>
                {!firstLogin ? (
                  <>
                    <div className="ob-private-scope">
                      {t("Compte enregistré", "Saved account")} · {result.hint}
                    </div>
                    {primary(
                      t(
                        "Se connecter avec ce compte",
                        "Sign in with saved account",
                      ),
                      "open",
                      { saved: true },
                    )}
                    <button type="button" onClick={() => selectAccount(true)}>
                      {t("Utiliser un autre compte", "Use another account")}
                    </button>
                  </>
                ) : (
                  !saved && (
                    <strong>
                      {t(
                        "Aucun compte enregistré pour ce site.",
                        "No saved login for this site.",
                      )}
                    </strong>
                  )
                )}
              </>
            )}
            {entry && !result.fields && (
              <p role="alert">
                {t(
                  "Rechargez le tableau de bord pour continuer.",
                  "Reload the dashboard to continue.",
                )}
              </p>
            )}
            {((firstLogin && result.fields) || form) && (
              <form
                key={state + revision}
                autoComplete="off"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (sending.current) return
                  const data = Object.fromEntries(new FormData(e.currentTarget))
                  e.currentTarget.reset()
                  run(
                    stage === "code"
                      ? "code"
                      : stage === "username"
                        ? "username"
                        : "login",
                    data,
                  )
                }}
              >
                <small>
                  {firstLogin
                    ? t(
                        "L’agent ne voit pas vos identifiants. Vous pourrez choisir de les enregistrer après la connexion.",
                        "The agent cannot see your credentials. You can choose to save them after sign-in.",
                      )
                    : t(
                        "Ces informations restent privées. L’agent attend.",
                        "Your details stay private. The agent is waiting.",
                      )}
                </small>
                {(stage === "credentials" || stage === "username") && (
                  <label>
                    {identifier}
                    <input
                      name="username"
                      autoComplete="off"
                      spellCheck={false}
                      required
                      maxLength={254}
                    />
                  </label>
                )}
                {(stage === "credentials" || stage === "password") && (
                  <label>
                    {t("Mot de passe", "Password")}
                    <input
                      name="password"
                      type="password"
                      autoComplete="off"
                      required
                      maxLength={1024}
                    />
                  </label>
                )}
                {state === "code" && (
                  <label>
                    {t("Code de vérification", "Verification code")}
                    <input
                      name="code"
                      autoComplete="one-time-code"
                      type="password"
                      required
                      minLength={4}
                      maxLength={16}
                    />
                  </label>
                )}
                <button type="submit">
                  {stage === "username"
                    ? t("Continuer", "Continue")
                    : retry
                      ? t("Réessayer", "Try again")
                      : firstLogin
                        ? t("Se connecter en privé", "Sign in privately")
                        : state === "code"
                          ? t("Vérifier le code", "Verify code")
                          : state === "username"
                            ? t("Continuer", "Continue")
                            : t("Se connecter", "Sign in")}
                </button>
              </form>
            )}
            {firstLogin && (
              <>
                {saved && (
                  <button type="button" onClick={() => selectAccount(false)}>
                    {t("Revenir au compte enregistré", "Back to saved account")}
                  </button>
                )}
              </>
            )}
            {(state === "device" || state === "checking") && (
              <>
                <p>
                  {t(
                    "Nous attendons la réponse du site. Cette étape se met à jour automatiquement.",
                    "Waiting for the site. This step updates automatically.",
                  )}
                </p>
                <button type="button" onClick={() => run("inspect")}>
                  {t("Voir le site en privé", "View site privately")}
                </button>
              </>
            )}
            {state === "unsupported" && (
              <p>
                {t(
                  "Le formulaire ou le changement de site empêche la connexion privée. Annulez ou utilisez une autre méthode.",
                  "This form or redirect is unsupported. Cancel or use another method.",
                )}
              </p>
            )}
            {state === "interrupted" && (
              <p>
                {t(
                  "Annulez et demandez une nouvelle connexion dans le fil.",
                  "Cancel and request a new sign-in in the conversation.",
                )}
              </p>
            )}
            {inspect && (
              <p>
                {result.submitted &&
                  t(
                    "Impossible de confirmer la connexion. ",
                    "Sign-in could not be confirmed. ",
                  )}
                {guide}
              </p>
            )}
            {(review || inspect) && image && (
              <>
                <button
                  type="button"
                  className={review ? "ob-login-preview" : ""}
                  onClick={() => {
                    setExpanded(true)
                    dialog.current?.showModal()
                  }}
                >
                  {review && (
                    <img
                      src={"data:image/jpeg;base64," + image}
                      alt={t(
                        "Compte dans Chrome privé",
                        "Account in private Chrome",
                      )}
                    />
                  )}
                  {review
                    ? t("Agrandir", "Enlarge")
                    : t("Ouvrir la vue privée", "Open private view")}
                </button>
                <dialog
                  ref={dialog}
                  className="ob-login-view"
                  onClose={() => setExpanded(false)}
                  data-ob-ui-protected="true"
                  aria-label={t("Chrome privé", "Private Chrome")}
                >
                  <div className="ob-private-top">
                    {address}
                    <time>{clock(left)}</time>
                    <button type="button" onClick={closeView}>
                      {t("Retour", "Back")}
                    </button>
                  </div>
                  <small>{item.label}</small>
                  {result.error && <p role="alert">{errors[result.error]}</p>}
                  {busy && <output>{t("Chargement…", "Loading…")}</output>}
                  <p>
                    {review
                      ? t(
                          "Vérifiez le compte avant de revenir à la demande.",
                          "Check the account before returning to the request.",
                        )
                      : guide}
                  </p>
                  <div className="ob-login-viewport">
                    <button
                      className="ob-web-image"
                      style={{ width: zoom ? "960px" : "100%" }}
                      disabled={review}
                      type="button"
                      aria-label={t(
                        "Flèches pour déplacer le pointeur, Entrée pour cliquer",
                        "Arrow keys to move the pointer, Enter to click",
                      )}
                      onKeyDown={(e) => {
                        if (
                          ![
                            "ArrowUp",
                            "ArrowDown",
                            "ArrowLeft",
                            "ArrowRight",
                          ].includes(e.key)
                        )
                          return
                        e.preventDefault()
                        const step = e.shiftKey ? 40 : 5
                        const { x, y } = cursor ?? { x: 480, y: 360 }
                        setCursor({
                          x: Math.max(
                            0,
                            Math.min(
                              959,
                              x +
                                (e.key === "ArrowLeft"
                                  ? -step
                                  : e.key === "ArrowRight"
                                    ? step
                                    : 0),
                            ),
                          ),
                          y: Math.max(
                            0,
                            Math.min(
                              719,
                              y +
                                (e.key === "ArrowUp"
                                  ? -step
                                  : e.key === "ArrowDown"
                                    ? step
                                    : 0),
                            ),
                          ),
                        })
                      }}
                      onClick={(e) => {
                        if (!e.detail) {
                          if (cursor) run("click", cursor)
                          else setCursor({ x: 480, y: 360 })
                          return
                        }
                        const r = e.currentTarget.getBoundingClientRect()
                        run("click", {
                          x: Math.floor(((e.clientX - r.left) * 960) / r.width),
                          y: Math.floor(((e.clientY - r.top) * 720) / r.height),
                        })
                      }}
                    >
                      <img
                        alt={t("Page privée du site", "Private site page")}
                        src={"data:image/jpeg;base64," + image}
                      />
                      {cursor && (
                        <i
                          aria-hidden="true"
                          style={{
                            left: cursor.x / 9.6 + "%",
                            top: cursor.y / 7.2 + "%",
                          }}
                        />
                      )}
                    </button>
                  </div>
                  <div className="ob-login-tools">
                    <button type="button" onClick={() => setZoom(!zoom)}>
                      {zoom ? t("Ajuster", "Fit") : t("Agrandir", "Zoom")}
                    </button>
                    {inspect && (
                      <>
                        <button
                          type="button"
                          onClick={() => run("scroll", { dy: -480 })}
                        >
                          ↑ {t("Haut", "Up")}
                        </button>
                        <button
                          type="button"
                          onClick={() => run("scroll", { dy: 480 })}
                        >
                          ↓ {t("Bas", "Down")}
                        </button>
                        {result.canBack && (
                          <button type="button" onClick={() => run("back")}>
                            {t("Onglet précédent", "Previous tab")}
                          </button>
                        )}
                        {result.submitted && !result.watching && (
                          <button type="button" onClick={() => run("read")}>
                            {t("Examiner ce compte", "Review this account")}
                          </button>
                        )}
                        {cancel}
                      </>
                    )}
                  </div>
                </dialog>
              </>
            )}
            {review && (
              <>
                <p className="ob-private-scope">
                  {t(
                    "L’agent pourra lire et modifier ce compte pour cette tâche pendant le temps restant.",
                    "The agent can read and modify this account for this task for the remaining time.",
                  )}{" "}
                  ({clock(left)})
                </p>
                <form
                  key={revision}
                  onSubmit={(e) => {
                    e.preventDefault()
                    run("share", {
                      save: new FormData(e.currentTarget).has("save"),
                    })
                  }}
                >
                  {result.canSave && (
                    <label>
                      <input name="save" type="checkbox" />
                      {saved
                        ? t(
                            "Remplacer les identifiants du coffre",
                            "Replace saved credentials",
                          )
                        : t("Enregistrer dans le coffre", "Save to vault")}
                    </label>
                  )}
                  <button type="submit">
                    {t(
                      "Confirmer ce compte et autoriser l’agent",
                      "Confirm account and grant access",
                    )}
                  </button>
                </form>
                <button type="button" onClick={() => run("inspect")}>
                  {t("Vérifier le profil en privé", "Check profile privately")}
                </button>
              </>
            )}
            {(review || inspect || form || state === "unsupported") && (
              <button
                type="button"
                onClick={() => {
                  setOtherAccount(true)
                  run("correct")
                }}
              >
                {state === "password"
                  ? t("Modifier l’identifiant", "Change email or phone")
                  : saved || review
                    ? t("Changer de compte", "Change account")
                    : t("Recommencer", "Start over")}
              </button>
            )}
          </fieldset>
          <footer>{cancel}</footer>
        </>
      )}
    </article>
  )
}

export function WebsiteAccess({ thread, en }: { thread: string; en: boolean }) {
  const [sessions, setSessions] = useState<NonNullable<Result["sessions"]>>([])
  const [now, setNow] = useState(Date.now)
  const [notice, setNotice] = useState("")
  const [uncertain, setUncertain] = useState(false)
  const [stopFailed, setStopFailed] = useState(false)
  useEffect(() => {
    let version = 0
    let active = false
    let timer: ReturnType<typeof setTimeout>
    async function sync() {
      clearTimeout(timer)
      const n = ++version
      if (document.hidden) return
      setNow(Date.now())
      const r = await request("", { action: "active", thread })
      if (n !== version) return
      setNow(Date.now())
      setUncertain(!r.sessions)
      if (r.sessions) {
        if (active && !r.sessions.length)
          setNotice(en ? "Access ended" : "Accès terminé")
        active = r.sessions.length > 0
        if (active) setNotice("")
        else setStopFailed(false)
        setSessions(r.sessions)
      }
      timer = setTimeout(sync, active ? 4000 : 30000)
    }
    void sync()
    document.addEventListener("visibilitychange", sync)
    accessUpdates.add(sync)
    return () => {
      version++
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", sync)
      accessUpdates.delete(sync)
    }
  }, [thread, en])
  useEffect(() => {
    if (!sessions.length) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [sessions.length])
  return (
    <>
      {notice && <output>{notice}</output>}
      {stopFailed && (
        <small role="alert">
          {en
            ? "Could not confirm stop. Try again."
            : "Arrêt non confirmé. Réessayez."}
        </small>
      )}
      {sessions.map((s) =>
        s.expires <= now ? (
          <small key={s.id}>{en ? "Access expired" : "Accès expiré"}</small>
        ) : (
          <div
            key={s.id}
            data-ob-ui-protected="true"
            className="ob-login-active"
          >
            <LockIcon width={16} height={16} />
            <strong>{s.origin}</strong>
            <span>
              {uncertain
                ? en
                  ? "Status unavailable"
                  : "État inconnu"
                : s.resumed
                  ? en
                    ? "Access active"
                    : "Accès actif"
                  : en
                    ? "Waiting to resume"
                    : "Reprise en attente"}{" "}
              · {clock(Math.max(0, Math.ceil((s.expires - now) / 1000)))}
            </span>
            <button
              type="button"
              onClick={async () => {
                const r = await request("", { action: "stop", id: s.id })
                setStopFailed(r.state !== "stopped")
                if (r.state === "stopped") {
                  setSessions((prev) => prev.filter((item) => item.id !== s.id))
                  setNotice(en ? "Access stopped" : "Accès arrêté")
                }
                for (const sync of accessUpdates) sync()
              }}
            >
              {en ? "Stop access" : "Arrêter l’accès"}
            </button>
          </div>
        ),
      )}
    </>
  )
}

export function WebsiteAccounts() {
  const { tr } = useDashboardText()
  const messages: Record<string, string> = {
    forbidden: tr("Ouvrez le tableau de bord dans une fenêtre sécurisée."),
    interrupted:
      tr("Connexion interrompue. Annulez cette demande et recommencez dans le fil."),
    offline: tr("Réponse perdue. Vérifiez l’état avant de poursuivre."),
    otherDevice: tr("Continuez sur l’appareil où vous avez ouvert Chrome."),
    stale: tr("La demande a changé. Vérifiez son état."),
    limited: tr("Trop de tentatives. Attendez 15 minutes."),
  }
  const [result, setResult] = useState<Result>()
  const load = useCallback(async (data?: Record<string, unknown>) => {
    if (data) {
      const answer = await request("", data)
      if (!["deleted", "stopped"].includes(answer.state)) {
        setResult(answer)
        return
      }
    }
    setResult(await request("", { action: "list" }))
  }, [])
  useEffect(() => {
    void load()
  }, [load])
  return (
    <section className="ob-web-accounts" data-ob-ui-protected="true">
      <strong>{tr("Comptes de sites web")}</strong>
      <p>
        {tr("Chaque connexion par le coffre demande votre accord. Supprimer les identifiants ferme aussi les sessions privées du site.")}
      </p>
      {result && messages[result.state] && (
        <p role="alert">{messages[result.state]}</p>
      )}
      {result?.sessions?.map((s) => (
        <div key={s.id}>
          {s.origin}{tr(" · jusqu’à ")}{new Date(s.expires).toLocaleTimeString(tr.locale)}{" "}
          <button
            type="button"
            onClick={() => void load({ action: "stop", id: s.id })}
          >
            {tr("Fermer la session")}
          </button>
        </div>
      ))}
      {result?.sites?.map((s) => (
        <div key={s.origin}>
          {s.origin}{" "}
          <button
            type="button"
            onClick={() => {
              if (window.confirm(tr("Supprimer les identifiants de {0} ?", s.origin)))
                void load({ action: "delete", ...s })
            }}
          >
            {tr("Supprimer")}
          </button>
        </div>
      ))}
      <button type="button" onClick={() => void load()}>
        {tr("Actualiser")}
      </button>
    </section>
  )
}
