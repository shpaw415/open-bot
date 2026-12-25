import { useCallback, useId, useLayoutEffect, useRef, useState } from "react"
import { vncFrameSrc } from "./chat-view"
import { useOverlayA11y } from "./dialog-a11y"
import { ComputerIcon } from "./icons"
import { observeFrame } from "./mobile-vnc/bridge"
import { useVisibleArea } from "./mobile-vnc/MobileScreenStage"
import { foreground, PrivateChromeView } from "./PrivateChromeView"
import { reasonText } from "./PrivateWebsiteCard"
import { useWebsiteRequest, type WebsiteLoginProps } from "./WebsiteLogin"

type ViewerWindow = Window & {
  UI?: {
    clipboardReceive: EventListener
    showVirtualKeyboard: () => void
    keyboardinputReset: () => void
    _androidTyped?: string
  }
}

function desktopSrc(path: string) {
  // Never use a different host, reconnect target or debug setting saved by
  // the general-purpose noVNC viewer. Only unlock the observed socket below.
  const { hostname, port, protocol } = window.location
  const secure = protocol === "https:"
  const options = new URLSearchParams({
    host: hostname,
    port: port || (secure ? "443" : "80"),
    encrypt: secure ? "1" : "0",
    reconnect: "0",
    shared: "1",
    logging: "warn",
  })
  return `${vncFrameSrc(path, false)}&${options}`
}

function DesktopLoginViewer({
  path,
  title,
  en,
  busy,
  finish,
  reconnect,
}: {
  path: string
  title: string
  en: boolean
  busy: string
  finish: () => void
  reconnect: () => void
}) {
  const t = (fr: string, english: string) => (en ? english : fr)
  const frame = useRef<HTMLIFrameElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const handback = useRef<HTMLButtonElement>(null)
  const [status, setStatus] = useState<"connecting" | "ready" | "error">(
    "connecting",
  )
  const [zoom, setZoom] = useState(false)
  const [pan, setPan] = useState(false)
  const ready = status === "ready"
  const src = desktopSrc(path)
  // The server already holds this conversation's screen. Use the normal
  // noVNC keyboard and pointer without taking or releasing another hold.
  useLayoutEffect(() => {
    const node = frame.current
    if (!node) return
    let detach = () => {}
    let stop = () => {}
    const fail = () => {
      clearTimeout(timeout)
      detach()
      stop()
      setStatus("error")
    }
    const timeout = setTimeout(fail, 20000)
    setStatus("connecting")
    stop = observeFrame(
      node,
      (canvas, rfb) => {
        const win = node.contentWindow as ViewerWindow | null
        const ui = win?.UI
        const doc = canvas.ownerDocument
        const input = doc.getElementById("noVNC_keyboardinput")
        if (!ui?.clipboardReceive || !rfb.removeEventListener || !input)
          return fail()
        // The frame starts view-only with the noVNC control bar hidden. Drop
        // clipboard events before making the actual framebuffer interactive.
        rfb.removeEventListener("clipboard", ui.clipboardReceive)
        const leave = (event: KeyboardEvent) => {
          if (event.key !== "Escape") return
          event.preventDefault()
          event.stopPropagation()
          handback.current?.focus()
        }
        const reset = () => {
          ui._androidTyped = ""
          ui.keyboardinputReset()
        }
        doc.addEventListener("keydown", leave, true)
        input.addEventListener("blur", reset)
        detach = () => {
          rfb.viewOnly = true
          doc.body.inert = true
          doc.removeEventListener("keydown", leave, true)
          input.removeEventListener("blur", reset)
        }
        canvas.tabIndex = 0
        rfb.focusOnClick = true
        rfb.viewOnly = false
        doc.body.inert = false
        clearTimeout(timeout)
        setStatus("ready")
      },
      fail,
    )
    return () => {
      clearTimeout(timeout)
      stop()
      detach()
    }
  }, [])
  useLayoutEffect(() => {
    const view = viewport.current
    if (!view || !zoom) return
    view.scrollLeft = (view.scrollWidth - view.clientWidth) / 2
    view.scrollTop = (view.scrollHeight - view.clientHeight) / 2
  }, [zoom])
  return (
    <>
      <div className="ob-login-tools">
        <button type="button" onClick={reconnect}>
          {t("Reconnecter", "Reconnect")}
        </button>
        {ready && (
          <>
            <button
              type="button"
              onClick={() => {
                setPan(false)
                setZoom(!zoom)
              }}
            >
              {zoom ? t("Ajuster", "Fit") : t("Agrandir", "Zoom in")}
            </button>
            {zoom && (
              <button
                type="button"
                aria-pressed={pan}
                onClick={() => setPan(!pan)}
              >
                {pan ? t("Interagir", "Interact") : t("Déplacer", "Pan")}
              </button>
            )}
            <button
              type="button"
              className="ob-desktop-login-keyboard"
              disabled={pan}
              onClick={(event) => {
                if (!event.isTrusted) return
                const win = frame.current?.contentWindow as ViewerWindow | null
                win?.UI?.showVirtualKeyboard()
              }}
            >
              {t("Clavier", "Keyboard")}
            </button>
          </>
        )}
      </div>
      <div className="ob-desktop-login-screen" ref={viewport} data-zoom={zoom}>
        {status === "error" ? (
          <p role="alert">
            {t(
              "Écran indisponible. Reconnectez-vous au bureau.",
              "Screen unavailable. Reconnect to the desktop.",
            )}
          </p>
        ) : (
          <>
            {!ready && (
              <output>
                {t("Connexion au bureau…", "Connecting to desktop…")}
              </output>
            )}
            <iframe
              ref={frame}
              title={title}
              src={src}
              allow="clipboard-read 'none'; clipboard-write 'none'"
              inert={!ready || pan || !!busy}
            />
          </>
        )}
      </div>
      <button
        ref={handback}
        type="button"
        disabled={!ready || !!busy}
        className="ob-private-primary"
        onClick={(event) => {
          if (event.isTrusted) finish()
        }}
      >
        {t("Je suis connecté. Rendre la main", "I’m signed in. Return control")}
      </button>
    </>
  )
}

function DesktopAccountReview({
  image,
  en,
  busy,
  finish,
  check,
}: {
  image: string
  en: boolean
  busy: boolean
  finish: () => void
  check: () => void
}) {
  const t = (fr: string, english: string) => (en ? english : fr)
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading")
  const [zoom, setZoom] = useState(false)
  if (status === "error")
    return (
      <>
        <p role="alert">
          {t(
            "Impossible d’afficher le compte.",
            "We couldn’t display the account.",
          )}
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={(event) => {
            if (event.isTrusted) {
              setStatus("loading")
              check()
            }
          }}
        >
          {t("Vérifier l’état", "Check status")}
        </button>
      </>
    )
  return (
    <>
      <strong aria-live="polite">
        {t("Est-ce le bon compte ?", "Is this the right account?")}
      </strong>
      <div className="ob-login-viewport" style={{ maxHeight: "58dvh" }}>
        <img
          className="ob-private-account"
          src={`data:image/jpeg;base64,${image}`}
          style={zoom ? { width: "auto", maxWidth: "none" } : undefined}
          alt={t("Compte affiché dans Chrome", "Account shown in Chrome")}
          onLoad={() => setStatus("ready")}
          onError={() => setStatus("error")}
        />
      </div>
      <button type="button" onClick={() => setZoom(!zoom)}>
        {zoom ? t("Ajuster", "Fit") : t("Agrandir", "Zoom in")}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={(event) => {
          if (event.isTrusted) check()
        }}
      >
        {t("Actualiser le compte", "Refresh account view")}
      </button>
      <p>
        {t(
          "L’agent poursuivra la tâche dans ce même profil Chrome. Si ce n’est pas le bon compte, annulez la demande.",
          "The agent will continue in this Chrome profile. If this is the wrong account, cancel the request.",
        )}
      </p>
      <button
        type="button"
        className="ob-private-primary"
        disabled={busy || status !== "ready"}
        onClick={(event) => {
          if (event.isTrusted) finish()
        }}
      >
        {t(
          "Confirmer le compte et rendre la main",
          "Confirm account and return control",
        )}
      </button>
    </>
  )
}

export function DesktopWebsiteLogin(props: WebsiteLoginProps) {
  const { item, en = false } = props
  const { result, busy, send, live, time, attach, interacted } =
    useWebsiteRequest(props)
  const { state, reason, path, stage, attemptsUsed, revision, image } = result
  const t = (fr: string, english: string) => (en ? english : fr)
  const site = item.spec.signIn?.desktop ?? "Chrome"
  const destination =
    site === "Google"
      ? "myaccount.google.com"
      : item.spec.signIn?.origin?.replace("https://", "")
  const title = t(`Connexion à ${site}`, `Sign in to ${site}`)
  const name = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const [requested, setRequested] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const close = useCallback(() => {
    dialog.current?.close()
    setRequested(false)
  }, [])
  const refusal = [
    "identifier",
    "password",
    "credentials",
    "invalid_code",
    "expired_code",
  ].includes(reason ?? "")
  const guided =
    state === "guided" &&
    result.error !== "stale" &&
    !!revision &&
    (attemptsUsed === 0 || attemptsUsed === 1) &&
    ["username", "credentials", "password", "code"].includes(stage ?? "")
  const rejected =
    state === "rejected" && attemptsUsed === 1 && !!revision && refusal
  const review = state === "review" && !!revision && !!image
  const opening = busy === "open" || busy === "retry" || state === "opening"
  const errors: Record<string, string> = {
    stillSigningIn: t(
      `Terminez la connexion et les vérifications sur ${site}. Consultez le message du site.`,
      `Finish signing in and complete any checks on ${site}. Read the message on the site.`,
    ),
    wrongPage: t(
      `Dans l’onglet de connexion, revenez à l’accueil de ${destination}, puis vérifiez le compte.`,
      `In the sign-in tab, return to the home page at ${destination} and check the account.`,
    ),
    notReady: t(
      "Attendez la fin du chargement de la page, puis réessayez.",
      "Wait for the page to finish loading, then try again.",
    ),
    tabClosed: t(
      "L’onglet de connexion a été fermé. Annulez et demandez une nouvelle connexion.",
      "The sign-in tab closed. Cancel and request a new sign-in.",
    ),
    wrongTab: t(
      `Sélectionnez l’onglet de connexion à ${site} et réessayez.`,
      `Select the ${site} sign-in tab and try again.`,
    ),
  }
  // Both cards receive status. Only the owner’s explicit fallback click may
  // open a viewer, and only on the matching request after two rejections.
  const desktop =
    state === "desktop" &&
    !!revision &&
    attemptsUsed === 2 &&
    (refusal || (reason && Object.hasOwn(errors, reason))) &&
    path === `desktop/view/websockify?token=${item.threadId}&login=${item.id}`
  const open = !!(requested && desktop && live)
  useOverlayA11y(open, close, dialog)
  useVisibleArea(dialog, open)
  useLayoutEffect(() => {
    const view = dialog.current
    if (open && view && !view.open) view.showModal()
    if (!open) setRequested(false)
  }, [open])
  useLayoutEffect(() => {
    if (
      !open &&
      live &&
      interacted.current &&
      !["opening", "checking", "guided"].includes(state) &&
      heading.current &&
      foreground(heading.current)
    )
      heading.current.focus({ preventScroll: true })
  }, [open, state, live, interacted])
  const messages: Record<string, string> = {
    guided: t(
      "Les champs de connexion ont changé. Vérifiez l’état pour continuer.",
      "Sign-in fields changed. Check status to continue.",
    ),
    checking:
      reason === "device"
        ? t(
            "Confirmez la connexion sur votre appareil. Nous attendons votre réponse…",
            "Approve sign-in on your device. Waiting for your response…",
          )
        : t(
            `Vérification de la connexion à ${site}…`,
            `Checking sign-in with ${site}…`,
          ),
    unsupported: t(
      "La connexion guidée s’est arrêtée.",
      "Guided sign-in stopped.",
    ),
    loading: t("Vérification en cours…", "Checking status…"),
    otherDevice: t(
      "Continuez sur l’appareil où vous avez commencé.",
      "Continue on the device where you started.",
    ),
    interrupted: t(
      "Connexion interrompue. Annulez et demandez une nouvelle connexion.",
      "Sign-in interrupted. Cancel and request a new sign-in.",
    ),
    held: t(
      "Rendez d’abord la main sur l’écran de cette conversation, puis réessayez.",
      "Return control of this conversation’s screen first, then try again.",
    ),
    busy: t(
      "Le bureau est occupé. Nouvelle vérification en cours…",
      "The desktop is busy. Checking again…",
    ),
    updateRequired: t(
      "Le bureau doit être mis à jour. Demandez à l’administrateur de mettre à jour Open-Bot.",
      "The desktop needs an update. Ask your administrator to update Open-Bot.",
    ),
    recording: t(
      "Arrêtez l’enregistrement de l’écran, puis réessayez.",
      "Stop screen recording, then try again.",
    ),
    offline: t(
      "Réponse perdue. Vérification en cours…",
      "Response lost. Checking status…",
    ),
    forbidden: t(
      "Ouvrez le tableau de bord dans une fenêtre sécurisée.",
      "Open the dashboard in a secure window.",
    ),
  }
  const message = opening
    ? t(`Ouverture de ${site} dans Chrome…`, `Opening ${site} in Chrome…`)
    : desktop || guided || rejected || review || state === "ready"
      ? ""
      : (messages[state] ??
        t("Bureau indisponible. Réessayez.", "Desktop unavailable. Try again."))
  function problem() {
    if (state === "unsupported" && reason === "timeout")
      return t(
        "La vérification a pris trop de temps.",
        "The sign-in check timed out.",
      )
    if (state === "unsupported" && reason === "unavailable")
      return t(
        "Les champs de connexion sont indisponibles.",
        "Sign-in fields are unavailable.",
      )
    if (
      rejected ||
      state === "unsupported" ||
      (desktop && refusal) ||
      (guided && result.error)
    )
      return reasonText({ identifier: "email_or_phone", ...result }, site, en)
  }
  const issue = problem()
  const cancel = (
    <button
      type="button"
      disabled={busy === "cancel" || busy === "finish"}
      onClick={(event) => {
        if (!event.isTrusted) return
        close()
        void send("cancel")
      }}
    >
      {busy === "cancel"
        ? t("Annulation…", "Cancelling…")
        : t("Annuler la demande", "Cancel request")}
    </button>
  )
  return (
    <article
      className="ob-question ob-private ob-web-login ob-private-login"
      data-ob-ui-protected="true"
      aria-labelledby={name}
      lang={en ? "en" : "fr"}
    >
      <div className="ob-private-top">
        <span>
          <ComputerIcon width={17} height={17} />
          {t("Bureau de la conversation", "Conversation desktop")}
        </span>
        {live && <time>{time}</time>}
      </div>
      <div className="ob-private-destinations">
        <h3 id={name} ref={heading} tabIndex={-1}>
          {title}
        </h3>
        <bdi dir="ltr">
          {item.spec.signIn?.origin}
          {site === "Google" && " → myaccount.google.com"}
        </bdi>
        <small>
          <bdi>{item.label}</bdi>
        </small>
      </div>
      {!live ? (
        <p role="alert">
          {t("Cette demande a expiré.", "This request expired.")}
        </p>
      ) : (
        <>
          <p className="ob-private-scope">
            {t(
              "Chrome s’ouvre sur votre bureau habituel. Les agents et applications du bureau peuvent voir cet écran. Votre compte reste accessible jusqu’à votre déconnexion, même si vous annulez cette demande.",
              "Chrome opens on your regular desktop. Agents and desktop apps can see this screen and use your account until you sign out, even if you cancel this request.",
            )}
          </p>
          {message && <output>{message}</output>}
          {issue && (
            <p role="alert" className="ob-private-error">
              {issue}
            </p>
          )}
          {(rejected || guided) && attemptsUsed === 1 && (
            <strong>
              {t("Il vous reste un essai.", "You have one try left.")}
            </strong>
          )}
          {desktop ? (
            <>
              <p>
                {t(
                  "Les deux essais ont échoué. Terminez la connexion sur le site depuis votre bureau.",
                  "Both sign-in attempts failed. Finish signing in on the site from your desktop.",
                )}
              </p>
              <button
                type="button"
                className="ob-private-primary"
                disabled={!!busy}
                onClick={(event) => {
                  if (event.isTrusted) setRequested(true)
                }}
              >
                {t("Terminer sur le bureau", "Finish on desktop")}
              </button>
            </>
          ) : guided ? (
            <>
              <strong aria-live="polite">
                {stage === "code"
                  ? t(
                      `Entrez votre code de vérification ${site}`,
                      `Enter your ${site} verification code`,
                    )
                  : stage === "password"
                    ? t(
                        `Entrez votre mot de passe ${site}`,
                        `Enter your ${site} password`,
                      )
                    : t(
                        `Utilisez les champs de ${site} ci-dessous.`,
                        `Use the ${site} fields below.`,
                      )}
              </strong>
              <PrivateChromeView
                key={revision}
                attach={attach}
                run={(action, data) => void send(action, revision, data)}
                en={en}
                site={site}
                stage={stage}
                manual={false}
                readOnly={false}
                interacted={interacted.current}
                busy={!!busy}
              />
            </>
          ) : review ? (
            <DesktopAccountReview
              key={revision}
              image={image}
              en={en}
              busy={!!busy}
              finish={() => void send("finish", revision)}
              check={() => void send("refresh", revision)}
            />
          ) : rejected ? (
            <button
              type="button"
              className="ob-private-primary"
              disabled={!!busy}
              onClick={(event) => {
                if (event.isTrusted) void send("retry", revision)
              }}
            >
              {t("Corriger mes informations", "Check my details")}
            </button>
          ) : ["ready", "held", "recording", "unavailable"].includes(state) &&
            !opening ? (
            <>
              <p>
                {t(
                  "Utilisez les champs du site dans cette carte. Ne partagez jamais vos identifiants ou codes dans le fil.",
                  "Use the site’s fields in this card. Never share your password or codes in chat.",
                )}
              </p>
              <button
                type="button"
                className="ob-private-primary"
                disabled={!!busy}
                onClick={(event) => {
                  if (event.isTrusted) void send("open")
                }}
              >
                {t("Commencer la connexion guidée", "Start guided sign-in")}
              </button>
            </>
          ) : (
            !opening &&
            state !== "loading" &&
            state !== "checking" &&
            (state !== "unsupported" ||
              ["changed", "timeout", "unknown"].includes(reason ?? "")) && (
              <button
                type="button"
                disabled={!!busy}
                onClick={(event) => {
                  if (event.isTrusted)
                    void send(
                      state === "unsupported" ? "refresh" : "status",
                      revision,
                    )
                }}
              >
                {t("Vérifier l’état", "Check status")}
              </button>
            )
          )}
          {state !== "otherDevice" && state !== "forbidden" && cancel}
        </>
      )}
      {open && path && (
        <dialog
          className="ob-login-view ob-desktop-login"
          ref={dialog}
          data-ob-ui-protected="true"
          aria-label={title}
          onCancel={close}
        >
          <div className="ob-private-top">
            <strong>{site}</strong>
            <time>{time}</time>
            <button type="button" onClick={close}>
              {t("Réduire", "Minimize")}
            </button>
            {cancel}
          </div>
          <p>
            <bdi dir="ltr">{item.spec.signIn?.origin}</bdi>
            {site === "Google" && (
              <span dir="ltr"> → myaccount.google.com</span>
            )}
            {" · "}
            {t(
              "Vérifiez l’adresse, terminez la connexion sur le site et vérifiez le compte avant de rendre la main.",
              "Check the address, finish signing in on the site and verify the account before returning control.",
            )}
            <span className="ob-desktop-login-escape">
              {t(
                " Échap pour revenir aux commandes.",
                " Press Esc to return to the controls.",
              )}
            </span>
          </p>
          {reason && !refusal && (
            <p className="ob-private-error" role="alert">
              {errors[reason]}
            </p>
          )}
          {busy === "finish" ? (
            <output>{t("Vérification…", "Checking…")}</output>
          ) : (
            <DesktopLoginViewer
              key={attempt}
              path={path}
              title={title}
              en={en}
              busy={busy}
              reconnect={() => setAttempt((n) => n + 1)}
              finish={() => void send("finish", revision)}
            />
          )}
        </dialog>
      )}
    </article>
  )
}
