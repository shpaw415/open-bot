import { useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { ApiHttpError } from "./api"
import {
  type ChromeAction,
  type ChromeProfile,
  type ChromeProfiles,
  labelAllowed,
  suggestedLabel,
  useChromeProfiles,
} from "./chrome-profiles"
import { DesktopWebsiteLogin } from "./DesktopWebsiteLogin"
import { useOverlayA11y } from "./dialog-a11y"
import { foreground } from "./PrivateChromeView"
import { chatThreadPath, PARAM_SCREEN } from "./routes"
import "./chrome-profiles.css"

type Props = {
  root: string
  title: string
  fr: boolean
  held: boolean
  onReturn: () => Promise<void>
  onBinding: (data: ChromeProfiles) => void
}

type Edit = {
  action: ChromeAction
  generation: number
  id?: string
  revision?: number
  name: string
}

function operationError(code: unknown, fr: boolean) {
  const messages: Record<string, [string, string]> = {
    profile_busy: [
      "Release Chrome in the other chat first.",
      "Libérez Chrome dans l’autre conversation.",
    ],
    screen_held: [
      "Return control and try again.",
      "Rendez la main et réessayez.",
    ],
    stale_binding: [
      "This screen changed. Check the current profile.",
      "L’écran a changé. Vérifiez le profil actuel.",
    ],
    needs_review: [
      "Check the Google account first.",
      "Vérifiez d’abord le compte Google.",
    ],
    update_required: [
      "Update the desktop image first.",
      "Mettez à jour l’image du bureau.",
    ],
    screen_busy: [
      "Finish the current task and close other apps before switching.",
      "Terminez la tâche et fermez les autres applications avant de changer de profil.",
    ],
    recording: [
      "Stop recording and Live Assist first.",
      "Arrêtez l’enregistrement et l’aide en direct.",
    ],
    desktop_sleeping: [
      "Open the desktop before choosing a profile.",
      "Ouvrez le bureau avant de choisir un profil.",
    ],
    thread_missing: [
      "Open the original chat before choosing a profile.",
      "Ouvrez la conversation d’origine avant de choisir un profil.",
    ],
    profile_storage: [
      "Free some desktop space before trying again.",
      "Libérez de l’espace sur le bureau et réessayez.",
    ],
    profile_unavailable: [
      "This profile is unavailable. Select a different one.",
      "Ce profil est indisponible. Choisissez-en un autre.",
    ],
    browser_unverified: [
      "Unable to verify Chrome. Check the selected profile before retrying.",
      "Chrome ne peut pas être vérifié. Vérifiez le profil sélectionné avant de réessayer.",
    ],
    duplicate_label: [
      "Choose a unique profile name.",
      "Choisissez un nom de profil unique.",
    ],
    login_in_progress: [
      "Finish the other sign-in first.",
      "Terminez l’autre connexion en cours.",
    ],
    screen_capacity: [
      "Free another screen and try again.",
      "Libérez un autre écran et réessayez.",
    ],
  }
  const pair =
    typeof code === "string" && Object.hasOwn(messages, code) && messages[code]
  if (pair) return pair[fr ? 1 : 0]
  return fr
    ? "Changement non confirmé. Vérifiez l’état du profil et réessayez."
    : "Change unconfirmed. Check the profile status and try again."
}

export function ChromeProfilePicker({
  root,
  title,
  fr,
  held,
  onReturn,
  onBinding,
}: Props) {
  const t = (en: string, french: string) => (fr ? french : en)
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useId()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState("")
  const [edit, setEdit] = useState<Edit>()
  const [label, setLabel] = useState("")
  const { data, error, update } = useChromeProfiles(root, !busy)
  const acknowledged = useRef(new Set<string>())
  const binding = useRef(onBinding)
  binding.current = onBinding
  useEffect(() => {
    if (!data?.enabled) return
    if (data.path) acknowledged.current.add(data.selected)
    binding.current(data)
  }, [data])
  const close = () => {
    if (busy) return
    setEdit(undefined)
    setOpen(false)
  }
  useOverlayA11y(open, close, dialog, busy, { backName: "chrome-profiles" })
  useLayoutEffect(() => {
    if (!open) return
    const view = dialog.current
    view?.showModal()
    return () => view?.close()
  }, [open])
  if (!open && !data?.enabled && !error) return null
  const standard = t("Default", "Par défaut")
  const nameOf = (id?: string) =>
    id === "default"
      ? standard
      : data?.profiles?.find((p) => p.id === id)?.label
  const current =
    nameOf(data?.selected) || t("Choose profile", "Choisir un profil")
  const selected = data?.profiles?.find((p) => p.id === data.selected)
  const review = selected?.state === "review"
  const elsewhere = selected?.inUse && selected.inUse !== root
  const login = data?.login
  const actions: Record<ChromeAction, string> = {
    check: t("Check Google account", "Vérifier le compte Google"),
    switch: t(
      "Close tabs and switch",
      "Fermer les onglets et changer de profil",
    ),
    release: t("Release Chrome", "Libérer Chrome"),
    create: t("Add Google profile", "Ajouter un profil Google"),
    rename: t("Rename", "Renommer"),
    delete: t("Delete local profile", "Supprimer le profil local"),
  }
  const execute = async (next: Edit, skipConfirmation = false) => {
    if (busy || !data?.enabled) return
    setBusy(true)
    setProblem("")
    try {
      const { action, generation, id, revision } = next
      const result = await update({
        action,
        generation,
        id,
        revision,
        ...(skipConfirmation && { skipConfirmation: true }),
        ...(["rename", "create", "delete"].includes(action) && {
          label: label.trim(),
        }),
      })
      setEdit(undefined)
      if (result && (action === "switch" || action === "release"))
        setOpen(false)
    } catch (error) {
      setProblem(
        operationError(
          error instanceof ApiHttpError ? error.body.code : "",
          fr,
        ),
      )
      setEdit(undefined)
      await update()
    } finally {
      setBusy(false)
    }
  }
  const choose = (action: ChromeAction, profile?: ChromeProfile) => {
    if (!data?.enabled || busy) return
    const next = {
      action,
      generation: data.generation,
      name:
        action === "release" && data.blocked
          ? t("Unavailable", "Indisponible")
          : (profile?.label ?? standard),
      id:
        action === "create" || action === "release"
          ? undefined
          : (profile?.id ?? "default"),
      revision: profile?.revision,
    }
    setProblem("")
    setLabel(
      action === "create"
        ? suggestedLabel(data, !fr)
        : action === "rename"
          ? next.name
          : "",
    )
    // A fresh disclosure is required the first time this chat uses a profile.
    if (
      action === "switch" &&
      data.empty &&
      (!profile || acknowledged.current.has(profile.id))
    ) {
      void execute(next, true)
    } else setEdit(next)
  }
  const row = (p?: ChromeProfile) => {
    const active = data?.selected === (p?.id ?? "default")
    const elsewhere = p?.inUse && p.inUse !== root ? p.inUse : ""
    const ready = !p || p.state === "ready"
    const name = p?.label ?? standard
    const status = elsewhere
      ? t("In use in another chat", "Utilisé dans une autre conversation")
      : !p
        ? t("Shared across chats", "Partagé entre les conversations")
        : p.state === "review" || p.state === "pending"
          ? t("Needs review", "À vérifier")
          : !ready
            ? t("Unavailable", "Indisponible")
            : active
              ? t("In this chat", "Dans cette conversation")
              : t("Available", "Disponible")
    return (
      <li key={p?.id ?? "default"}>
        <div className="ob-chrome-row">
          <span>
            <bdi>{name}</bdi>
            {active && " ✓"}
            <small>{status}</small>
            {!!p?.checkedAt && (
              <small>
                {t("Last checked", "Dernière vérification")} ·{" "}
                {new Date(p.checkedAt).toLocaleString(fr ? "fr-CA" : "en-CA")}
              </small>
            )}
          </span>
          {elsewhere ? (
            <a href={`${chatThreadPath(elsewhere)}&${PARAM_SCREEN}=1`}>
              {t("Open chat", "Ouvrir la conversation")}
            </a>
          ) : !active && ready ? (
            <button type="button" onClick={() => choose("switch", p)}>
              {t("Use", "Utiliser")} <bdi>{name}</bdi>
            </button>
          ) : (
            p &&
            (ready || p.state === "review") && (
              <button type="button" onClick={() => choose("check", p)}>
                {actions.check}
              </button>
            )
          )}
        </div>
        {p && !elsewhere && (
          <details>
            <summary>
              {t("Manage", "Gérer")} <bdi>{name}</bdi>
            </summary>
            {!active && ready && (
              <button type="button" onClick={() => choose("check", p)}>
                {actions.check}
              </button>
            )}
            <button type="button" onClick={() => choose("rename", p)}>
              {actions.rename}
            </button>
            {!p.inUse && (
              <button type="button" onClick={() => choose("delete", p)}>
                {actions.delete}
              </button>
            )}
          </details>
        )}
      </li>
    )
  }
  const needsName = edit && ["rename", "create", "delete"].includes(edit.action)
  const valid =
    !needsName ||
    (edit.action === "delete"
      ? label === edit.name
      : data && labelAllowed(data, label, edit.id))
  return (
    <>
      <button
        type="button"
        className="ob-chrome-trigger"
        data-ob-ui-protected="true"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(e) => {
          if (!e.isTrusted) return
          setOpen(true)
          setProblem("")
          void update()
        }}
      >
        Chrome ·{" "}
        <bdi>
          {data?.blocked
            ? t("Recover", "Récupérer")
            : login
              ? t("Sign-in", "Connexion")
              : review
                ? t("Review", "Vérifier")
                : current}
        </bdi>{" "}
        ▾
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            className="ob-chrome-sheet"
            data-ob-ui-protected="true"
            onClickCapture={(e) => {
              if (!e.isTrusted || !foreground(e.target as HTMLElement)) {
                e.preventDefault()
                e.stopPropagation()
              }
            }}
            onCancel={(e) => {
              e.preventDefault()
              close()
            }}
            aria-labelledby={heading}
            lang={fr ? "fr" : "en"}
          >
            <header>
              <h2 id={heading}>{t("Chrome profiles", "Profils Chrome")}</h2>
              <button type="button" onClick={close} disabled={busy}>
                {t("Close", "Fermer")}
              </button>
            </header>
            <p aria-live="polite">
              <bdi>{title}</bdi> · <bdi>{current}</bdi>
            </p>
            {data?.blocked && (
              <p role="alert">
                {t(
                  "Chrome stopped responding during a change. Release Chrome to verify the screen is closed before choosing a profile.",
                  "Chrome ne répond plus. Libérez Chrome pour vérifier la fermeture de l’écran avant de choisir un profil.",
                )}
              </p>
            )}
            {elsewhere && (
              <p>
                {t(
                  "Open the other chat to release Chrome, or choose another profile here.",
                  "Ouvrez l’autre conversation pour libérer Chrome ou choisissez un autre profil ici.",
                )}
              </p>
            )}
            {review && !login && (
              <p>
                {t(
                  "Check the account before reopening Chrome or choose another profile. Cancelling does not sign out of Google.",
                  "Vérifiez le compte avant de rouvrir Chrome ou choisissez un autre profil. Annuler ne vous déconnecte pas de Google.",
                )}
              </p>
            )}
            {problem && <p role="alert">{problem}</p>}
            {busy && (
              <output>{t("Updating Chrome…", "Mise à jour de Chrome…")}</output>
            )}
            {error || !data?.enabled ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void update()}
              >
                {t("Reload profiles", "Recharger les profils")}
              </button>
            ) : login ? (
              <DesktopWebsiteLogin
                key={login.id}
                manageProfile
                en={!fr}
                item={{
                  id: login.id,
                  label: `${title} · ${nameOf(login.profileId) ?? current}`,
                  threadId: root,
                  createdAt: login.expiresAt - 900000,
                  expiresAt: login.expiresAt,
                  source: "profile",
                  spec: {
                    kind: "approval",
                    title: "Google",
                    context: "",
                    question: "",
                    options: [],
                    recommended: null,
                    signIn: {
                      chrome: true,
                      desktop: "Google",
                      origin: "https://accounts.google.com",
                      report: "",
                    },
                  },
                }}
                answered={(_, receipt) => {
                  if (receipt) setOpen(false)
                  void update()
                }}
              />
            ) : held ? (
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true)
                  try {
                    await onReturn()
                  } finally {
                    setBusy(false)
                  }
                }}
              >
                {t(
                  "Return control to continue",
                  "Rendre la main pour continuer",
                )}
              </button>
            ) : (
              <fieldset disabled={busy}>
                {edit ? (
                  <>
                    <h3>
                      {actions[edit.action]}
                      {edit.action !== "create" && (
                        <>
                          {" "}
                          · <bdi>{edit.name}</bdi>
                        </>
                      )}
                    </h3>
                    {["check", "create", "switch"].includes(edit.action) && (
                      <>
                        {edit.action !== "switch" && (
                          <strong dir="ltr">
                            accounts.google.com → myaccount.google.com
                          </strong>
                        )}
                        <p>
                          {t(
                            "Switching closes Chrome tabs in this chat and changes all sites. Save your work. Agents and apps on this shared desktop can see sign-in and use the account even if you cancel.",
                            "Le changement ferme les onglets Chrome de cette conversation et concerne tous les sites. Enregistrez votre travail. Les agents et applications du bureau partagé peuvent voir la connexion et utiliser votre compte même après une annulation.",
                          )}
                        </p>
                      </>
                    )}
                    {edit.action === "release" && (
                      <p>
                        {t(
                          "Close this screen and keep browser data. Choose a profile to reopen Chrome.",
                          "Fermez cet écran en conservant vos données. Choisissez un profil pour rouvrir Chrome.",
                        )}
                      </p>
                    )}
                    {edit.action === "delete" && (
                      <>
                        <p>
                          {t(
                            "Remove local sessions, history and site data. Downloads and older backups remain. Sign out on Google separately to end access elsewhere.",
                            "Supprimez les sessions, l’historique et les données locales. Les téléchargements et sauvegardes restent. Déconnectez-vous aussi de Google pour mettre fin aux autres accès.",
                          )}
                        </p>
                        {data.profiles
                          .find((p) => p.id === edit.id)
                          ?.bindings?.map((id) => (
                            <p key={id}>
                              <a href={chatThreadPath(id)}>
                                {t("Affected chat", "Conversation touchée")} ·{" "}
                                {id.slice(-6)}
                              </a>
                            </p>
                          ))}
                      </>
                    )}
                    {needsName && (
                      <label>
                        {edit.action === "delete"
                          ? t(
                              "Type the name to confirm",
                              "Tapez le nom pour confirmer",
                            )
                          : t("Profile name", "Nom du profil")}
                        <input
                          value={label}
                          maxLength={40}
                          autoComplete="off"
                          onChange={(e) => setLabel(e.target.value)}
                        />
                        {!valid && edit.action !== "delete" && (
                          <small role="alert">
                            {t(
                              "Choose a unique name.",
                              "Choisissez un nom unique.",
                            )}
                          </small>
                        )}
                      </label>
                    )}
                    <div className="ob-chrome-actions">
                      <button type="button" onClick={() => setEdit(undefined)}>
                        {t("Cancel", "Annuler")}
                      </button>
                      <button
                        className="primary"
                        type="button"
                        disabled={!valid}
                        onClick={() => void execute(edit)}
                      >
                        {actions[edit.action]}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    {!data.blocked && (
                      <ul>
                        {row()}
                        {data.profiles.map(row)}
                      </ul>
                    )}
                    <div className="ob-chrome-actions">
                      {!data.blocked && (
                        <button
                          type="button"
                          className="primary"
                          onClick={() => choose("create")}
                        >
                          + {actions.create}
                        </button>
                      )}
                      {(data.blocked ||
                        (data.selected !== "paused" &&
                          !elsewhere &&
                          !review)) && (
                        <button
                          type="button"
                          onClick={() => choose("release", selected)}
                        >
                          {actions.release}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </fieldset>
            )}
          </dialog>,
          document.body,
        )}
    </>
  )
}
