import { useCallback, useEffect, useRef, useState } from "react"
import type { Question } from "./AgentQuestions"
import { useOverlayA11y } from "./dialog-a11y"
import { LockIcon } from "./icons"
import {
  foreground,
  PrivateChromeView,
  type ViewerProps,
} from "./PrivateChromeView"
import type { WebsiteResult } from "./WebsiteLogin"

// Only the broker can supply a failure code. Page prose and field values are
// never displayed in a dashboard message or used to decide whether to retry.
export function reasonText(result: WebsiteResult, site: string, en: boolean) {
  const t = (fr: string, english: string) => (en ? english : fr)
  const identifier = {
    email: t("votre adresse e-mail", "your email"),
    phone: t("votre numéro de téléphone", "your phone number"),
    email_or_username: t(
      "votre courriel ou votre identifiant",
      "your email or username",
    ),
    email_or_phone: t(
      "votre adresse e-mail ou votre numéro de téléphone",
      "your email or phone number",
    ),
    username: t("votre identifiant", "your username"),
  }[result.identifier ?? "username"]
  const messages: Record<string, string> = {
    different_account: t(
      "Utilisez un autre compte sur le site.",
      "Use a different account on the site.",
    ),
    identifier: t(
      `${site} n’a pas reconnu cet identifiant.`,
      `${site} didn’t recognize that ${result.identifier === "phone" ? "phone number" : result.identifier === "email" ? "email" : result.identifier === "email_or_phone" ? "email or phone number" : result.identifier === "email_or_username" ? "email or username" : "username"}.`,
    ),
    password: t(
      `${site} a refusé ce mot de passe.`,
      `${site} didn’t accept that password.`,
    ),
    credentials: t(
      `${site} n’a pas accepté ces identifiants.`,
      `${site} didn’t accept those sign-in details.`,
    ),
    invalid_code: t(
      "Le site a refusé ce code de vérification.",
      "The site didn’t accept that verification code.",
    ),
    expired_code: t(
      "Ce code a expiré. Utilisez un nouveau code.",
      "That code expired. Use a new code.",
    ),
    locked: t(
      `${site} a verrouillé ce compte. Suivez les étapes de déverrouillage sur le site.`,
      `${site} locked this account. Follow the site’s instructions to unlock it.`,
    ),
    limited: t(
      "Trop de tentatives. Attendez avant de demander une nouvelle connexion.",
      "Too many attempts. Wait before requesting a new sign-in.",
    ),
    recovery: t(
      "Le site vous demande de récupérer votre compte. Faites-le directement sur le site.",
      "The site requires account recovery. Complete recovery directly on the site.",
    ),
    denied: t(
      "L’autorisation de connexion a été refusée.",
      "Sign-in approval was denied.",
    ),
    timeout: t(
      "Nous n’avons pas reçu votre confirmation à temps.",
      "We didn’t receive approval in time.",
    ),
    unknown: t(
      `Impossible de confirmer la connexion à ${site}. Nous n’avons pas renvoyé vos identifiants.`,
      `We couldn’t tell whether ${site} signed you in. We haven’t sent your details again.`,
    ),
    changed: t("La page de connexion a changé.", "The sign-in page changed."),
    destination: t(
      "La page a changé de site. Nous avons interrompu la connexion pour vous protéger.",
      "The page went to an unexpected site. We stopped sign-in to protect you.",
    ),
    closed: t(
      "Le navigateur privé s’est fermé. Demandez une nouvelle connexion.",
      "The private browser closed. Request a new sign-in.",
    ),
    isolation: t(
      "Impossible de donner accès à ce compte en toute sécurité. La fenêtre privée a été fermée.",
      "We couldn’t share this account safely. We closed the private window.",
    ),
    unavailable: t(
      "La connexion privée est indisponible pour cette page.",
      "Private sign-in isn’t available on this page.",
    ),
    invalid_username: t(`Entrez ${identifier}.`, `Enter ${identifier}.`),
    invalid_password: t("Entrez votre mot de passe.", "Enter your password."),
    invalid_code_format: t(
      "Entrez le code de vérification complet.",
      "Enter the full verification code.",
    ),
    invalid: t(
      "Vérifiez les champs avant de continuer.",
      "Check the fields before you continue.",
    ),
    codePending: t(
      "Le site affiche encore le champ du code.",
      "The site is still asking for a code.",
    ),
    occupied: t(
      "Une autre connexion est en cours pour ce site.",
      "Another sign-in is in progress for this site.",
    ),
  }
  const code = result.error ?? result.reason
  return code
    ? (messages[code] ??
        t(
          "Impossible de confirmer cette étape.",
          "We couldn’t confirm this step.",
        ))
    : undefined
}

type Props = Pick<ViewerProps, "run" | "attach" | "en" | "interacted"> & {
  item: Question
  result: WebsiteResult
  time: string
  busy: string
}

export function PrivateWebsiteCard({
  item,
  result,
  time,
  en,
  busy,
  run,
  attach,
  interacted,
}: Props) {
  const { state, saved, revision, recipient, manual, attemptsUsed = 0 } = result
  const t = (fr: string, english: string) => (en ? english : fr)
  const origin = item.spec.signIn?.origin ?? ""
  const site = result.siteName || origin.replace(/^https:\/\//, "")
  const [other, setOther] = useState(false)
  const [view, setView] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const open = view && !!time && state === "manual"
  const closeView = useCallback(() => {
    dialog.current?.close()
    setView(false)
  }, [])
  useOverlayA11y(open, closeView, dialog)
  useEffect(() => {
    const d = dialog.current
    if (open && d && !d.open) d.showModal()
    if (
      !open &&
      state !== "busy" &&
      interacted &&
      heading.current &&
      foreground(heading.current)
    )
      heading.current.focus({ preventScroll: true })
  }, [open, interacted, state])
  const entry = state === "ready"
  const usingSaved = entry && saved && !other
  const stage = entry ? result.fields : state
  const guided =
    !usingSaved &&
    ["code", "username", "credentials", "password"].includes(stage ?? "")
  const review = state === "review"
  const manualReady = state === "manual_ready"
  const oneLeft = (state === "rejected" || entry) && attemptsUsed === 1
  const problem = reasonText(result, site, en)
  const busyAction = busy && !["status", "observe"].includes(busy)
  const titles: Record<string, string> = {
    ready: t(`Connexion à ${site}`, `Sign in to ${site}`),
    username: t(`Connexion à ${site}`, `Sign in to ${site}`),
    credentials: t(`Connexion à ${site}`, `Sign in to ${site}`),
    password: t(`Mot de passe ${site}`, `${site} password`),
    code: t(
      `Entrez votre code de vérification ${site}`,
      `Enter your ${site} verification code`,
    ),
    checking: t("Vérification de la connexion…", "Checking sign-in…"),
    device: t("Confirmez sur votre appareil", "Approve on your device"),
    rejected: t("Vérifiez vos identifiants", "Check your sign-in details"),
    manual_ready: t("Connexion sur le site", "Sign in on the site"),
    manual: t("Connexion privée sur le site", "Private sign-in on the site"),
    review: t("Est-ce votre compte ?", "Is this your account?"),
    stopped: t("Connexion interrompue", "Sign-in stopped"),
    unsupported: t("Connexion indisponible", "Sign-in unavailable"),
    interrupted: t(
      "Le navigateur privé s’est fermé. Demandez une nouvelle connexion.",
      "The private browser closed. Request a new sign-in.",
    ),
    forbidden: t(
      "Ouvrez le tableau de bord sécurisé.",
      "Open the secure dashboard.",
    ),
    otherDevice: t(
      "Continuez sur l’appareil où vous avez commencé.",
      "Continue on the device where you started.",
    ),
    offline: t(
      "Connexion perdue. Vérification en cours…",
      "Connection lost. Checking status…",
    ),
  }

  const action = (
    name: string,
    label: string,
    onClick: () => void = () => run(name),
    primary = false,
  ) => (
    <button
      type="button"
      className={primary ? "ob-private-primary" : undefined}
      data-private-action={name}
      disabled={name === "cancel" ? busy === "cancel" : !!busy}
      onClick={(event) => {
        if (event.isTrusted) onClick()
      }}
    >
      {label}
    </button>
  )
  const cancel = action("cancel", t("Annuler", "Cancel"))
  const manualNote = t(
    "L’agent ne voit pas cette fenêtre. Entrez vos identifiants sur le site. Open-bot ne les enregistrera pas.",
    "The agent can’t see this window. Enter your details on the site. Open-bot won’t save them.",
  )
  const addresses = (
    <div className="ob-private-destinations">
      <strong>
        <bdi dir="ltr">{origin}</bdi>
      </strong>
      {recipient && recipient !== origin && (
        <div>
          {t("Connexion sur", "Sign in at")} <bdi dir="ltr">{recipient}</bdi>
        </div>
      )}
      <small>
        <bdi>{item.label}</bdi>
      </small>
    </div>
  )
  const viewer = revision && (
    <PrivateChromeView
      key={revision}
      run={run}
      attach={attach}
      en={en}
      interacted={interacted || other}
      manual={state === "manual"}
      readOnly={!!result.readOnly}
      stage={stage}
      site={site}
      busy={!!busy}
    />
  )

  return (
    <article
      className="ob-question ob-private ob-web-login ob-private-login"
      data-ob-ui-protected="true"
    >
      <div className="ob-private-top">
        <span>
          <LockIcon width={17} height={17} />
          {t("Chrome privé", "Private Chrome")}
        </span>
        {time && <time>{time}</time>}
        {time && cancel}
      </div>
      {addresses}
      {!time ? (
        <p role="alert">
          {t(
            "Cette demande a expiré. Demandez une nouvelle connexion.",
            "This request expired. Ask for a new sign-in.",
          )}
        </p>
      ) : (
        <>
          <h3 ref={heading} tabIndex={-1} aria-live="polite">
            {busyAction
              ? t("Connexion en cours…", "Working…")
              : (titles[state] ??
                t("Vérification en cours…", "Checking status…"))}
          </h3>
          {(problem || oneLeft) && (
            <p className="ob-private-error" role="alert">
              {problem}{" "}
              {oneLeft &&
                t("Il vous reste un essai.", "You have one try left.")}
            </p>
          )}
          {(entry || guided) && (
            <small>
              {t(
                "L’agent attend. Vous vérifierez le compte avant de lui donner accès.",
                "The agent is waiting. You’ll check the account before granting access.",
              )}
            </small>
          )}
          {usingSaved ? (
            <>
              {action(
                "open",
                t(
                  `Utiliser le compte ${site} enregistré`,
                  `Use saved ${site} account`,
                ) + (result.hint ? ` · ${result.hint}` : ""),
                () => run("open", { saved: true }),
                true,
              )}
              {action(
                "other",
                t("Utiliser un autre compte", "Use another account"),
                () => setOther(true),
              )}
            </>
          ) : (
            guided && (
              <>
                {viewer}
                {entry &&
                  saved &&
                  action(
                    "saved",
                    t("Revenir au compte enregistré", "Back to saved account"),
                    () => setOther(false),
                  )}
                {state === "password" &&
                  action(
                    "correct",
                    t("Modifier l’identifiant", "Change email or phone"),
                  )}
              </>
            )
          )}
          {oneLeft &&
            state === "rejected" &&
            action(
              "correct",
              t("Corriger mes identifiants", "Check my details"),
              () => {
                setOther(true)
                run("correct")
              },
              true,
            )}
          {(state === "checking" || state === "device") && (
            <p>
              {t(
                "Nous attendons la réponse du site. Cette étape se met à jour automatiquement.",
                "Waiting for the site. This step updates automatically.",
              )}
            </p>
          )}
          {manualReady && attemptsUsed >= 2 && (
            <strong>
              {t(
                "Deux essais effectués. Aucun autre essai automatique.",
                "Both attempts have been used. We won’t try again automatically.",
              )}
            </strong>
          )}
          {manualReady && (
            <p>
              {result.canManual
                ? manualNote
                : t(
                    "Impossible d’ouvrir cette page en privé.",
                    "We can’t open this page privately.",
                  )}
            </p>
          )}
          {result.canManual &&
            state !== "manual" &&
            state !== "stopped" &&
            !review &&
            action(
              "manual",
              t("Terminer la connexion moi-même", "Finish signing in yourself"),
              () => {
                setView(true)
                run("manual")
              },
              manualReady,
            )}
          {(state === "stopped" ||
            state === "unsupported" ||
            (manualReady && !result.canManual)) && (
            <p>
              {t(
                "L’agent n’a pas accès à votre compte.",
                "The agent has no access to your account.",
              )}
            </p>
          )}
          {state === "manual" && (
            <>
              {action(
                "resume",
                t("Reprendre la connexion privée", "Resume private sign-in"),
                () => setView(true),
                true,
              )}
              {open && (
                <dialog
                  ref={dialog}
                  className="ob-login-view ob-manual-login"
                  aria-label={titles.manual}
                  data-ob-ui-protected="true"
                  onCancel={closeView}
                  onClose={closeView}
                >
                  <header>
                    <div className="ob-private-top">
                      <span>
                        <LockIcon width={17} height={17} />
                        {t("Chrome privé", "Private Chrome")}
                      </span>
                      <time>{time}</time>
                      {action("close", t("Retour", "Back"), closeView)}
                      {cancel}
                    </div>
                    {addresses}
                  </header>
                  <small>{manualNote}</small>
                  {problem && (
                    <p role="alert" className="ob-private-error">
                      {problem}
                    </p>
                  )}
                  {viewer}
                </dialog>
              )}
            </>
          )}
          {review && (
            <AccountReview
              key={revision}
              result={result}
              en={en}
              busy={!!busy}
              time={time}
              run={run}
              manual={manual}
            />
          )}
        </>
      )}
    </article>
  )
}

function AccountReview({
  result,
  en,
  busy,
  time,
  run,
  manual,
}: Pick<Props, "en" | "time" | "run" | "result"> & {
  busy: boolean
  manual?: boolean
}) {
  const t = (fr: string, english: string) => (en ? english : fr)
  const [save, setSave] = useState(false)
  const canSave = result.canSave && !manual
  return (
    <>
      {result.identity && (
        <strong>
          <bdi>{result.identity}</bdi>
        </strong>
      )}
      {result.image && (
        <img
          className="ob-private-account"
          src={`data:image/jpeg;base64,${result.image}`}
          alt={t("Compte dans Chrome privé", "Account in private Chrome")}
        />
      )}
      <p className="ob-private-scope">
        {t(
          "L’agent pourra lire et modifier ce compte pour cette tâche pendant le temps restant.",
          "The agent can read and change this account for this task for the remaining time.",
        )}{" "}
        ({time})
      </p>
      <fieldset disabled={busy}>
        {canSave && (
          <label>
            <input
              type="checkbox"
              checked={save}
              onChange={(e) => {
                if (e.isTrusted) setSave(e.currentTarget.checked)
              }}
            />
            {result.saved
              ? t("Remplacer le compte enregistré", "Replace saved login")
              : t("Enregistrer ce compte", "Save this login")}
          </label>
        )}
        <button
          type="button"
          className="ob-private-primary"
          data-private-action="share"
          disabled={!result.identity}
          onClick={(e) => {
            if (e.isTrusted) run("share", { save: !!canSave && save })
          }}
        >
          {t("Autoriser l’accès", "Allow access")}
        </button>
        <button
          type="button"
          data-private-action="correct"
          onClick={(e) => {
            if (e.isTrusted) run("correct")
          }}
        >
          {t("Mauvais compte", "Wrong account")}
        </button>
      </fieldset>
    </>
  )
}
