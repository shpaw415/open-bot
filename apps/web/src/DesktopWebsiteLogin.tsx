import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  profileChoice,
  suggestedLabel,
  useChromeProfiles,
  viewerPathMatches,
} from "./chrome-profiles"
import "./chrome-profiles.css"
import { vncFrameSrc } from "./chat-view"
import { useOverlayA11y } from "./dialog-a11y"
import { ChevronDownIcon, KeyIcon, LockIcon } from "./icons"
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
  review,
  reconnect,
}: {
  path: string
  title: string
  en: boolean
  busy: string
  review: () => void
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
              "La page est indisponible. Réessayez.",
              "The page is unavailable. Try again.",
            )}
          </p>
        ) : (
          <>
            {!ready && (
              <output>{t("Ouverture du site…", "Opening the site…")}</output>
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
          if (event.isTrusted && foreground(event.currentTarget)) review()
        }}
      >
        {t("Vérifier le compte", "Review account")}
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
  back,
}: {
  image: string
  en: boolean
  busy: boolean
  finish: () => void
  check: () => void
  back?: () => void
}) {
  const t = (fr: string, english: string) => (en ? english : fr)
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading")
  const [zoom, setZoom] = useState(false)
  const returnToSite = back && (
    <button
      type="button"
      disabled={busy}
      onClick={(event) => {
        if (event.isTrusted && foreground(event.currentTarget)) back()
      }}
    >
      {t("Retour au site", "Back to site")}
    </button>
  )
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
            if (event.isTrusted && foreground(event.currentTarget)) {
              setStatus("loading")
              check()
            }
          }}
        >
          {t("Actualiser", "Refresh")}
        </button>
        {returnToSite}
      </>
    )
  return (
    <>
      <strong aria-live="polite">
        {t("Est-ce le bon compte ?", "Is this the right account?")}
      </strong>
      <div className="ob-login-viewport" style={{ maxHeight: "58dvh" }}>
        <button
          type="button"
          className="ob-connect-preview"
          aria-label={zoom ? t("Ajuster", "Fit") : t("Agrandir", "Zoom in")}
          aria-pressed={zoom}
          onClick={() => setZoom(!zoom)}
        >
          <img
            className="ob-private-account"
            src={`data:image/jpeg;base64,${image}`}
            style={zoom ? { width: "auto", maxWidth: "none" } : undefined}
            alt={t("Aperçu du compte", "Account preview")}
            onLoad={() => setStatus("ready")}
            onError={() => setStatus("error")}
          />
          <span aria-hidden="true">
            {zoom ? t("Ajuster", "Fit") : t("Agrandir", "Zoom in")}
          </span>
        </button>
      </div>
      <p className="ob-connect-notice">
        {t(
          "En confirmant, vous autorisez l’agent à reprendre la tâche avec ce compte dans Chrome. Annuler ne vous déconnecte pas du site.",
          "Confirm to let the agent resume your task with this account in Chrome. Cancelling won’t sign you out of the site.",
        )}
      </p>
      <div className="ob-connect-actions">
        {returnToSite}
        <button
          type="button"
          disabled={busy}
          onClick={(event) => {
            if (event.isTrusted && foreground(event.currentTarget)) check()
          }}
        >
          {t("Actualiser", "Refresh")}
        </button>
        <button
          type="button"
          className="ob-private-primary"
          disabled={busy || status !== "ready"}
          onClick={(event) => {
            if (event.isTrusted && foreground(event.currentTarget)) finish()
          }}
        >
          {t("Utiliser ce compte", "Use this account")}
        </button>
      </div>
    </>
  )
}

// Chat and Requests can show the same question. Share only the identifier
// of a step with uncertain input, even if its dialog is closed and remounted.
const unchecked = new Map<string, { revision: string; expires: number }>()
function entryGuard(id: string, expires: number) {
  return {
    get current() {
      const record = unchecked.get(id)
      return record && record.expires > Date.now() ? record.revision : undefined
    },
    set current(revision: string | undefined) {
      if (unchecked.get(id)?.revision === revision) return
      if (!revision) {
        unchecked.delete(id)
        return
      }
      const record = { revision, expires }
      unchecked.set(id, record)
      setTimeout(
        () => {
          if (unchecked.get(id) === record) unchecked.delete(id)
        },
        Math.max(0, expires - Date.now()),
      )
    },
  }
}

export function connectionSite(name: string, en: boolean) {
  if (en) return name
  if (name === "Outlook (work or school)") return "Outlook (travail ou école)"
  return name
}

export function DesktopWebsiteLogin(props: WebsiteLoginProps) {
  const { item, en = false } = props
  const { result, busy, send, live, time, attach, recover } =
    useWebsiteRequest(props)
  const { state, reason, path, stage, attemptsUsed, revision, image } = result
  const t = (fr: string, english: string) => (en ? english : fr)
  const site = connectionSite(item.spec.signIn?.desktop ?? "Chrome", en)
  const ai = !!result.aiLogin
  const steam = ["Steam Store", "Steam Community", "Steam Support"].includes(
    site,
  )
  const entryCheck = useMemo(
    () => entryGuard(item.id, item.expiresAt),
    [item.id, item.expiresAt],
  )
  const title = t(`Connexion à ${site}`, `Sign in to ${site}`)
  const name = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const [requested, setRequested] = useState(false)
  const [entering, setEntering] = useState(false)
  const [showSite, setShowSite] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const close = useCallback(() => {
    dialog.current?.close()
    setRequested(false)
    setShowSite(false)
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
    (ai
      ? stage === "username" || stage === "code"
      : ["username", "credentials", "password", "code"].includes(stage ?? ""))
  const rejected =
    state === "rejected" && attemptsUsed === 1 && !!revision && refusal
  const review = state === "review" && !!revision && !!image
  const errors: Record<string, string> = {
    stillSigningIn: t(
      `Terminez la connexion à ${site}, y compris les vérifications demandées.`,
      `Finish signing in to ${site}, including any verification steps.`,
    ),
    wrongPage: t(
      `Revenez à la page d’accueil de ${site}, puis réessayez.`,
      `Go back to the ${site} home page and try again.`,
    ),
    notReady: t(
      "Attendez la fin du chargement de la page, puis réessayez.",
      "Wait for the page to finish loading, then try again.",
    ),
    tabClosed: t(
      "La page a été fermée. Annulez et demandez une nouvelle connexion.",
      "The page closed. Cancel and request a new sign-in.",
    ),
    wrongTab: t(
      `Revenez à la page de connexion de ${site} et réessayez.`,
      `Return to the ${site} sign-in page and try again.`,
    ),
  }
  const desktop =
    state === "desktop" &&
    !!revision &&
    attemptsUsed === 2 &&
    (refusal ||
      reason === "returned" ||
      (reason && Object.hasOwn(errors, reason))) &&
    viewerPathMatches(path, item.threadId, item.id)
  const open = requested && live
  const cancelling = busy === "cancel"
  // Chat and the request center share receipts. Only the copy that the
  // owner opened can mount any viewer, including the two-failure fallback.
  const expanded = !!(open && !entering && !cancelling && desktop && showSite)
  useLayoutEffect(() => {
    if (review) setShowSite(false)
  }, [review])
  useOverlayA11y(open, close, dialog)
  useVisibleArea(dialog, expanded)
  useLayoutEffect(() => {
    const view = dialog.current
    if (!open) return
    if (view && !view.open) view.showModal()
    return () => view?.close()
  }, [open])
  useLayoutEffect(() => {
    if (
      open &&
      !entering &&
      !guided &&
      !expanded &&
      state !== "checking" &&
      (state !== "review" || revision) &&
      heading.current &&
      foreground(heading.current)
    ) {
      dialog.current?.scrollTo?.(0, 0)
      heading.current.focus({ preventScroll: true })
    }
  }, [open, entering, state, guided, expanded, revision])

  const start = ["ready", "held", "recording", "unavailable"].includes(state)
  const chooseProfile = site === "Google" && !props.manageProfile
  const {
    data: profiles,
    error: profileError,
    update: refreshProfiles,
  } = useChromeProfiles(chooseProfile && live ? item.threadId : "")
  const [choiceId, setChoiceId] = useState<string>()
  const [newLabel, setNewLabel] = useState<string>()
  const selectedId = choiceId ?? profiles?.selected ?? ""
  const label =
    newLabel ?? (profiles?.enabled ? suggestedLabel(profiles, en) : "")
  const target = profiles?.enabled
    ? profileChoice(profiles, selectedId, label)
    : undefined
  const needSelection =
    chooseProfile && start && profiles?.enabled !== false && !target
  const blocked = [
    "invalid",
    "offline",
    "busy",
    "stale",
    "otherDevice",
    "forbidden",
    "interrupted",
    "updateRequired",
  ].includes(state)
  const canCancel = state !== "otherDevice" && state !== "forbidden"
  const opening = busy === "open" || busy === "retry" || state === "opening"
  const checking =
    entering || opening || state === "loading" || state === "checking"
  const deviceApproval = steam
    ? t(
        "Ouvrez Steam Guard sur votre téléphone. Confirmez la connexion uniquement si vous l’avez demandée. Nous attendons votre réponse…",
        "Open Steam Guard on your phone. Approve the sign-in only if you requested it. Waiting for your response…",
      )
    : t(
        `Confirmez la connexion à ${site} sur votre appareil. Nous attendons votre réponse…`,
        `Approve the ${site} sign-in on your device. Waiting for your response…`,
      )
  const approvalMessage =
    reason === "aiInbox"
      ? t(
          `Vérifiez vos courriels. Confirmez la connexion à ${site} si vous l’avez demandée. Si vous recevez un code, saisissez-le ici quand le site vous le demande. Ne partagez ni lien ni code dans le clavardage.`,
          `Check your email. Approve the ${site} sign-in if you requested it. If you receive a code, enter it here when prompted. Never share links or codes in chat.`,
        )
      : deviceApproval
  const messages: Record<string, string> = {
    ready: t("Vous pouvez vous connecter.", "You can now sign in."),
    guided: t(
      "Vérification des champs en cours…",
      "Checking the latest sign-in fields…",
    ),
    checking:
      reason === "slow"
        ? t(
            `${site} prend plus de temps que prévu. Nous continuons à vérifier sans renvoyer vos informations.`,
            `${site} is taking longer than usual. We’ll keep checking without sending your details again.`,
          )
        : reason === "device" || reason === "aiInbox"
          ? approvalMessage
          : t(
              `Vérification de la connexion à ${site}… Vos informations ne seront pas renvoyées.`,
              `Checking your ${site} sign-in… We won’t resend your details.`,
            ),
    loading: t("Vérification en cours…", "Checking sign-in…"),
    otherDevice: t(
      "Continuez sur l’appareil où vous avez commencé.",
      "Continue on the device where you started.",
    ),
    invalid: t(
      "Profil invalide. Annulez et réessayez.",
      "Invalid profile. Cancel and try again.",
    ),
    interrupted: t(
      "La connexion a été interrompue. Annulez et demandez une nouvelle connexion.",
      "Sign-in was interrupted. Cancel and request a new sign-in.",
    ),
    held: t(
      "Votre écran est déjà en cours d’utilisation. Réessayez dès qu’il sera disponible.",
      "Your screen is in use. Try again when it’s available.",
    ),
    busy: t(
      "Connexion occupée. Nouvelle vérification en cours…",
      "Sign-in is busy. Checking again…",
    ),
    updateRequired: t(
      "Open-Bot doit être mis à jour. Contactez votre administrateur.",
      "Open-Bot needs an update. Contact your administrator.",
    ),
    recording: t(
      "Arrêtez l’enregistrement de l’écran et réessayez.",
      "Stop screen recording and try again.",
    ),
    unavailable: t(
      "Connexion indisponible. Réessayez.",
      "Sign-in is unavailable. Try again.",
    ),
    offline: t(
      "Connexion interrompue. Nous vérifions où vous en êtes…",
      "Connection lost. Checking your progress…",
    ),
    forbidden: t(
      "Ouvrez Open-Bot dans une fenêtre sécurisée.",
      "Use a secure window to open Open-Bot.",
    ),
  }
  const message = opening
    ? t(`Ouverture de ${site}…`, `Opening ${site}…`)
    : entering
      ? messages.loading
      : (messages[state] ??
        t(
          "Vérifiez la connexion pour continuer.",
          "Check your sign-in to continue.",
        ))

  function instruction() {
    if (stage === "code")
      return t(
        `Entrez votre code de vérification ${site}`,
        `Enter your ${site} verification code`,
      )
    if (stage === "password")
      return t(
        `Entrez votre mot de passe ${site}`,
        `Enter your ${site} password`,
      )
    if (stage === "credentials")
      return steam
        ? t(
            "Entrez votre nom de compte Steam et votre mot de passe",
            "Enter your Steam account name and password",
          )
        : t(
            `Entrez vos identifiants ${site}`,
            `Enter your ${site} sign-in details`,
          )
    if (steam)
      return t(
        "Entrez votre nom de compte Steam",
        "Enter your Steam account name",
      )
    if (result.identifier === "username")
      return t("Entrez votre identifiant", "Enter your username")
    if (result.identifier === "email_or_username")
      return t(
        "Entrez votre courriel ou votre identifiant",
        "Enter your email or username",
      )
    if (result.identifier === "email")
      return t("Entrez votre adresse courriel", "Enter your email address")
    return t(
      "Entrez votre courriel ou votre numéro de téléphone",
      "Enter your email or phone number",
    )
  }

  function problem() {
    if (guided && steam && result.error === "invalid_username")
      return t(
        "Entrez votre nom de compte Steam.",
        "Enter your Steam account name.",
      )
    if (
      guided &&
      steam &&
      result.error === "correction_required" &&
      (stage === "username" || reason === "identifier")
    )
      return t(
        "Corrigez votre nom de compte Steam avant de réessayer.",
        "Correct your Steam account name before trying again.",
      )
    if (guided && result.error === "correction_required")
      return stage === "code"
        ? t("Entrez un autre code.", "Enter a different code.")
        : stage === "password" || reason === "password"
          ? t(
              "Corrigez le mot de passe saisi avant de réessayer.",
              "Correct the password you entered before trying again.",
            )
          : stage === "username" || reason === "identifier"
            ? t(
                "Corrigez votre identifiant avant de réessayer.",
                "Correct your email, phone number or username before trying again.",
              )
            : t(
                "Corrigez vos identifiants avant de réessayer.",
                "Change your sign-in details before trying again.",
              )
    if (review && result.error === "review_again")
      return t(
        "Impossible de confirmer le compte. Vérifiez l’aperçu mis à jour et réessayez.",
        "We couldn’t confirm the account. Check the updated preview and try again.",
      )
    if (state === "unsupported" && reason === "account_picker")
      return t(
        "Microsoft demande de choisir un compte enregistré et ne propose pas de saisir votre adresse. Aucun essai n’a été déduit. Annulez cette demande.",
        "Microsoft requires a saved account and hasn’t offered email sign-in. This didn’t use a try. Cancel this request.",
      )
    if (steam && state === "unsupported" && reason === "steam_guard")
      return t(
        "Steam Guard demande un code que cette fenêtre ne peut pas envoyer. Aucun essai n’a été déduit. Annulez cette demande.",
        "Steam Guard needs a code that this window can’t submit. This didn’t use a try. Cancel this request.",
      )
    if (ai && rejected && reason === "expired_code")
      return t(
        "Ce code a expiré. Réessayez pour en demander un autre.",
        "That code expired. Try again to request a new one.",
      )
    if (state === "unsupported" && reason === "ai_password")
      return t(
        `${site} demande un mot de passe. Cette fenêtre ne prend en charge que la connexion sans mot de passe. Aucun essai n’a été déduit. Annulez cette demande.`,
        `${site} requires a password. This window only supports passwordless sign-in. This didn’t use a try. Cancel this request.`,
      )
    if (state === "unsupported" && reason === "ai_challenge")
      return t(
        `${site} demande une vérification que cette fenêtre ne peut pas effectuer. Aucun essai n’a été déduit. Annulez cette demande.`,
        `${site} requires a verification step this window can’t complete. This didn’t use a try. Cancel this request.`,
      )
    if (state === "unsupported" && reason === "challenge")
      return t(
        `${site} demande une vérification que cette fenêtre ne peut pas afficher. Aucun essai n’a été déduit. Annulez cette demande pour arrêter.`,
        `${site} requires a check this window can’t display. This didn’t use a try. Cancel this request to stop.`,
      )
    if (state === "unsupported" && reason === "correction_changed")
      return t(
        "Le site a remplacé le formulaire. Annulez et demandez une nouvelle connexion.",
        "The site replaced the sign-in form. Cancel and request a new sign-in.",
      )
    if (state === "unsupported" && reason === "unconfirmed")
      return t(
        `Impossible de confirmer la connexion à ${site}. Annulez cette demande, puis demandez une nouvelle connexion.`,
        `We couldn’t confirm your ${site} sign-in. Cancel this request and ask for a new sign-in.`,
      )
    if (uncertain) {
      const detail =
        reason === "changed"
          ? t(
              `Le formulaire de ${site} a changé.`,
              `The sign-in form on ${site} changed.`,
            )
          : reason === "timeout"
            ? t(
                `Le délai de réponse de ${site} est écoulé.`,
                `We timed out waiting for ${site}.`,
              )
            : t(
                `Impossible de confirmer la connexion à ${site}.`,
                `We can’t confirm your ${site} sign-in yet.`,
              )
      return (
        detail +
        t(
          " Vérifiez l’état une dernière fois sans renvoyer vos informations.",
          " Check the status one last time without resending your details.",
        )
      )
    }
    if (state === "unsupported" && reason === "unavailable")
      return t(
        "Les champs de connexion sont indisponibles.",
        "Sign-in fields are unavailable.",
      )
    if (
      rejected ||
      state === "unsupported" ||
      (desktop && refusal) ||
      (guided && (result.error || refusal))
    )
      return reasonText({ identifier: "email_or_phone", ...result }, site, en)
  }
  function signInChoice() {
    if (state === "accountPicker" && site.startsWith("Outlook"))
      return {
        action: "enterEmail",
        description: t(
          "Microsoft affiche des comptes enregistrés. Utilisez votre adresse courriel pour choisir votre compte.",
          "Microsoft is showing saved accounts. Enter your email to choose which account to use.",
        ),
        label: t("Continuer avec mon courriel", "Continue with email"),
      }
    if (!ai) return
    if (state === "aiEntry")
      return {
        action: "openLogin",
        description: t(
          `Ouvrez la page de connexion de ${site} dans cette fenêtre.`,
          `Open the ${site} sign-in page in this window.`,
        ),
        label: t("Continuer vers la connexion", "Continue to sign-in"),
      }
    if (state === "aiEmail")
      return {
        action: "chooseEmail",
        description: t(
          `Utilisez votre adresse courriel pour vous connecter à ${site}.`,
          `Use your email address to sign in to ${site}.`,
        ),
        label: t("Continuer avec mon courriel", "Continue with email"),
      }
    if (state === "aiCode")
      return {
        action: "sendCode",
        description: t(
          `${site} peut vous envoyer un code de connexion à usage unique.`,
          `${site} can send you a one-time sign-in code.`,
        ),
        label: t("Envoyer un code à usage unique", "Send a one-time code"),
      }
  }
  const choice = signInChoice()
  const uncertain =
    state === "unsupported" &&
    ["changed", "timeout", "unknown"].includes(reason ?? "")
  const issue = problem()
  const minimize = t("Réduire", "Minimize")
  function stepLabel() {
    if (entering || start || blocked || cancelling) return
    if (review) return t("Vérification du compte", "Account review")
    if (desktop) return t("Site complet", "Full site")
    if (rejected) return t("Nouvel essai", "New attempt")
    if (guided) {
      if (refusal) return t("Correction", "Correct your details")
      if (stage === "code")
        return t("Code de vérification", "Verification code")
      if (stage === "password") return t("Mot de passe", "Password")
      if (stage === "username") return t("Identifiant", "Account identifier")
      return t("Identifiants", "Sign-in details")
    }
    if (choice) return t("Mode de connexion", "Sign-in method")
    if (state === "persistence") return t("Préférences", "Preferences")
    if (reason === "aiInbox")
      return t("Confirmation par courriel", "Email approval")
    if (reason === "device")
      return t("Confirmation sur votre appareil", "Device approval")
    return t("État de la connexion", "Sign-in status")
  }
  const step = stepLabel()
  const checkAgain = (
    <button
      type="button"
      className={uncertain ? "ob-private-primary" : undefined}
      disabled={!!busy}
      onClick={(event) => {
        if (event.isTrusted && foreground(event.currentTarget))
          void send(state === "unsupported" ? "refresh" : "status", revision)
      }}
    >
      {uncertain
        ? busy === "refresh"
          ? t("Vérification…", "Checking…")
          : t("Vérifier l’état", "Check status")
        : t("Vérifier à nouveau", "Check again")}
    </button>
  )
  const cancel = canCancel && (
    <button
      type="button"
      className="ob-connect-cancel"
      disabled={cancelling || busy === "finish"}
      onClick={(event) => {
        if (!event.isTrusted || !foreground(event.currentTarget)) return
        void send("cancel")
      }}
    >
      {cancelling ? t("Annulation…", "Cancelling…") : t("Annuler", "Cancel")}
    </button>
  )
  const address = (
    <bdi dir="ltr" className="ob-connect-address">
      {item.spec.signIn?.origin}
      {result.aiLogin?.origins.map((origin) => ` → ${origin}`)}
      {site === "Google" && " → myaccount.google.com"}
      {site.startsWith("Outlook") && " → Microsoft"}
    </bdi>
  )
  const notice = (
    <p className="ob-connect-notice">
      {ai &&
        t(
          "Cette connexion au site ne change pas l’accès aux modèles dans Open-Bot. ",
          "Signing in to this website leaves model access in Open-Bot unchanged. ",
        )}
      {t(
        "Les agents et applications de votre bureau peuvent voir l’écran de connexion et utiliser votre compte jusqu’à votre déconnexion, même si vous annulez.",
        "Agents and apps on your desktop can see the sign-in screen and use the account until you sign out, even if you cancel.",
      )}
    </p>
  )
  const passwordless =
    ai &&
    t(
      " Utilisez un code ou confirmez par courriel. Ne saisissez pas de mot de passe.",
      " Use a code or email approval. Do not enter a password.",
    )
  const retryLabel = t("Réessayer", "Try again")
  const connect = t(`Se connecter à ${site}`, `Connect to ${site}`)
  const resume = t("Reprendre la connexion", "Resume sign-in")
  const refreshable = state !== "unsupported" || uncertain
  return (
    <article
      className="ob-question ob-private ob-web-login ob-private-login ob-connect"
      data-ob-ui-protected="true"
      aria-labelledby={name}
      lang={en ? "en" : "fr"}
    >
      <div className="ob-connect-summary" inert={open}>
        <div className="ob-connect-heading">
          <span className="ob-connect-symbol">
            <KeyIcon width={20} height={20} />
          </span>
          <div>
            <h3 id={name}>{site}</h3>
            {address}
          </div>
        </div>
        <small>
          <bdi>{item.label}</bdi>
        </small>
        {!live ? (
          <p role="alert">
            {t("Cette demande a expiré.", "This request expired.")}
          </p>
        ) : (
          <>
            {start && notice}
            {start && chooseProfile && profileError && (
              <button type="button" onClick={() => void refreshProfiles()}>
                {t("Recharger les profils Chrome", "Reload Chrome profiles")}
              </button>
            )}
            {start && profiles?.enabled && (
              <div className="ob-chrome-choice">
                <label>
                  {t("Profil Chrome", "Chrome profile")}
                  <select
                    value={selectedId}
                    disabled={!!busy || entering}
                    onChange={(event) => setChoiceId(event.target.value)}
                  >
                    {profiles.selected === "paused" && (
                      <option value="paused" disabled>
                        {t("Choisir un profil", "Choose a profile")}
                      </option>
                    )}
                    <option value="default">
                      {t("Par défaut · partagé", "Default · shared")}
                    </option>
                    {profiles.profiles.map((profile) => {
                      const busyElsewhere =
                        profile.inUse && profile.inUse !== profiles.sessionId
                      return (
                        <option
                          key={profile.id}
                          value={profile.id}
                          disabled={
                            !!busyElsewhere || profile.state !== "ready"
                          }
                        >
                          {profile.label}
                          {busyElsewhere
                            ? t(" · utilisé", " · in use")
                            : profile.state !== "ready"
                              ? t(" · indisponible", " · unavailable")
                              : ""}
                        </option>
                      )
                    })}
                    <option value="create">
                      {t("Ajouter un profil Google", "Add Google profile")}
                    </option>
                  </select>
                </label>
                {selectedId === "create" && (
                  <label>
                    {t("Nom du profil", "Profile name")}
                    <input
                      value={label}
                      maxLength={40}
                      autoComplete="off"
                      disabled={!!busy || entering}
                      onChange={(e) => setNewLabel(e.target.value)}
                    />
                    {!target && (
                      <small role="alert">
                        {t(
                          "Choisissez un nom unique.",
                          "Choose a unique name.",
                        )}
                      </small>
                    )}
                  </label>
                )}
                {(selectedId !== profiles.selected || profiles.generation > 0) && (
                  <small>
                    {t(
                      "La connexion ferme les onglets Chrome de cette conversation. Le profil choisi s’applique à tous les sites. Enregistrez votre travail.",
                      "Connecting closes Chrome tabs in this chat. The chosen profile applies to all sites. Save your work first.",
                    )}
                  </small>
                )}
              </div>
            )}
            {(blocked ||
              state === "loading" ||
              (start && state !== "ready")) && <output>{message}</output>}
            <div className="ob-connect-actions">
              {blocked
                ? checkAgain
                : state !== "loading" && (
                    <button
                      type="button"
                      className="ob-private-primary"
                      disabled={!!busy || entering || needSelection}
                      onClick={async (event) => {
                        if (
                          !event.isTrusted ||
                          !foreground(event.currentTarget)
                        )
                          return
                        // A resumed connection can have advanced while hidden.
                        // Wait for its current state before showing private data.
                        setEntering(true)
                        setRequested(true)
                        try {
                          await send(
                            start ? "open" : "status",
                            undefined,
                            start ? target : undefined,
                          )
                        } finally {
                          setEntering(false)
                        }
                      }}
                    >
                      {start ? connect : resume}
                    </button>
                  )}
              {!open && cancel}
            </div>
          </>
        )}
      </div>
      {open && (
        <dialog
          className={`ob-login-view ob-connect-dialog${expanded ? " ob-desktop-login" : ""}`}
          ref={dialog}
          data-ob-ui-protected="true"
          aria-labelledby={name + "-title"}
          onCancel={(event) => {
            event.preventDefault()
            close()
          }}
        >
          <header className="ob-connect-heading">
            <span className="ob-connect-symbol">
              <LockIcon width={19} height={19} />
            </span>
            <div>
              <h3 ref={heading} id={name + "-title"} tabIndex={-1}>
                {step && <span className="ob-connect-step">{step}</span>}
                {review ? t(`Compte ${site}`, `${site} account`) : title}
              </h3>
              {address}
            </div>
            {expanded && cancel}
            <button
              type="button"
              className="ob-connect-close"
              aria-label={minimize}
              title={minimize}
              onClick={close}
            >
              <ChevronDownIcon width={22} height={22} />
            </button>
          </header>
          {cancelling ? (
            <output className="ob-connect-wait">
              {t("Annulation de la demande…", "Cancelling sign-in request…")}
            </output>
          ) : expanded && path ? (
            <>
              <p>
                {t(
                  `Terminez la connexion à ${site}, puis vérifiez le compte. L’agent attend votre confirmation.`,
                  `Finish signing in to ${site}, then review the account. The agent will wait for your confirmation.`,
                )}
                {passwordless}
                <span className="ob-desktop-login-escape">
                  {t(
                    " Appuyez sur Échap pour revenir aux boutons.",
                    " Press Esc to return to these buttons.",
                  )}
                </span>
              </p>
              {reason && Object.hasOwn(errors, reason) && (
                <p className="ob-private-error" role="alert">
                  {errors[reason]}
                </p>
              )}
              {busy === "review" ? (
                <output>{t("Vérification…", "Checking…")}</output>
              ) : (
                <DesktopLoginViewer
                  key={attempt}
                  path={path}
                  title={title}
                  en={en}
                  busy={busy}
                  reconnect={() => setAttempt((n) => n + 1)}
                  review={() => void send("review", revision)}
                />
              )}
            </>
          ) : choice && !checking && revision ? (
            <>
              <p>{choice.description}</p>
              <button
                type="button"
                className="ob-private-primary"
                disabled={!!busy}
                onClick={(event) => {
                  if (event.isTrusted && foreground(event.currentTarget))
                    void send(choice.action, revision)
                }}
              >
                {choice.label}
              </button>
            </>
          ) : state === "persistence" &&
            !checking &&
            revision &&
            site.startsWith("Outlook") ? (
            <>
              <strong>
                {t(
                  "Rester connecté à Microsoft ?",
                  "Stay signed in to Microsoft?",
                )}
              </strong>
              <p>
                {t(
                  "Sur ce bureau partagé, Microsoft peut garder votre compte connecté même après la fermeture de Chrome.",
                  "On this shared desktop, Microsoft can keep your account signed in after Chrome closes.",
                )}
              </p>
              <div className="ob-connect-actions">
                {(["once", "stay"] as const).map((choice) => (
                  <button
                    key={choice}
                    type="button"
                    disabled={!!busy}
                    className={
                      choice === "stay" ? "ob-private-primary" : undefined
                    }
                    onClick={(event) => {
                      if (event.isTrusted && foreground(event.currentTarget))
                        void send(choice, revision)
                    }}
                  >
                    {choice === "stay"
                      ? t("Oui, rester connecté", "Yes, stay signed in")
                      : t("Non, cette fois seulement", "No, just this time")}
                  </button>
                ))}
              </div>
            </>
          ) : checking || busy === "finish" ? (
            <output className="ob-connect-wait">
              {reason === "device" &&
                !steam &&
                !ai &&
                image &&
                !entering &&
                !opening && (
                  <img
                    className="ob-connect-number"
                    src={`data:image/jpeg;base64,${image}`}
                    alt={t(
                      "Numéro à confirmer dans Microsoft Authenticator",
                      "Number to match in Microsoft Authenticator",
                    )}
                  />
                )}
              {busy === "finish"
                ? t("Vérification du compte…", "Checking your account…")
                : message}
            </output>
          ) : (
            <>
              {issue && (
                <p
                  className={
                    uncertain ? "ob-connect-status" : "ob-private-error"
                  }
                  role={uncertain ? "status" : "alert"}
                >
                  {issue}
                  {(rejected || guided) && attemptsUsed === 1 && (
                    <strong>
                      {" "}
                      {t("Il vous reste un essai.", "You have one try left.")}
                    </strong>
                  )}
                </p>
              )}
              {desktop ? (
                <>
                  <p>
                    {refusal &&
                      t(
                        "Les deux essais ont échoué. Vous pouvez terminer la connexion sur le site dans cette fenêtre.",
                        "Both sign-in attempts failed. You can finish on the full site in this window.",
                      )}
                    {reason && errors[reason]}
                    {reason === "returned" &&
                      t(
                        "Revenez au site pour vérifier ou changer de compte.",
                        "Return to the site to check or switch accounts.",
                      )}
                    {passwordless}
                  </p>
                  <button
                    type="button"
                    className="ob-private-primary"
                    disabled={!!busy}
                    onClick={(event) => {
                      if (event.isTrusted && foreground(event.currentTarget))
                        setShowSite(true)
                    }}
                  >
                    {t(`Continuer sur ${site}`, `Continue on ${site}`)}
                  </button>
                </>
              ) : guided ? (
                <>
                  <strong
                    className={steam ? undefined : "ob-connect-instruction"}
                    aria-live="polite"
                  >
                    {instruction()}
                  </strong>
                  <PrivateChromeView
                    key={revision}
                    connection
                    entryCheck={entryCheck}
                    revision={revision}
                    identifier={result.identifier}
                    usernameLabel={
                      steam
                        ? t("Nom de compte Steam", "Steam account name")
                        : undefined
                    }
                    attach={attach}
                    recover={recover}
                    run={(action, data) => void send(action, revision, data)}
                    en={en}
                    site={steam ? "Steam" : site}
                    stage={stage}
                    manual={false}
                    readOnly={false}
                    interacted={true}
                    busy={!!busy && busy !== "status"}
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
                  back={
                    attemptsUsed === 2
                      ? () => {
                          setShowSite(true)
                          void send("back", revision)
                        }
                      : undefined
                  }
                />
              ) : rejected || start ? (
                <>
                  {start && notice}
                  {start && state !== "ready" && <output>{message}</output>}
                  <button
                    type="button"
                    className="ob-private-primary"
                    disabled={!!busy}
                    onClick={(event) => {
                      if (event.isTrusted)
                        void send(rejected ? "retry" : "open", revision)
                    }}
                  >
                    {start && state === "ready" ? connect : retryLabel}
                  </button>
                </>
              ) : (
                <>
                  {!issue && <output>{message}</output>}
                  {refreshable && checkAgain}
                </>
              )}
            </>
          )}
          {!expanded && !cancelling && (
            <div className="ob-connect-end">
              {cancel}
              <time>
                {t("Expire dans", "Expires in")} {time}
              </time>
            </div>
          )}
        </dialog>
      )}
    </article>
  )
}
