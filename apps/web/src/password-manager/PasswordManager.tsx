import { useCallback, useEffect, useId, useRef, useState } from "react"
import type {
  RecordEnvelope,
  Ticket,
} from "../../../control/src/password-manager/protocol"
import AccessibleDialog, {
  DialogContent,
  DialogTitle,
} from "../AccessibleDialog"
import type { EventStream } from "../hooks"
import { CloseIcon, LockIcon, VpnKeyIcon } from "../icons"
import { accountsBySite } from "./accounts"
import { LiveSource } from "./LiveSource"
import { AccountLabel, type EditorMode, VaultEditor } from "./VaultEditor"
import {
  api,
  type Entry,
  loadVault,
  prepareSave,
  prepareSend,
  type Unlocked,
  unlock,
} from "./vault"
import "./password-manager.css"

type Props = { owner: string; fr: boolean }
type RequestProps = Props &
  Pick<EventStream, "subscribe" | "reconnects"> & {
    sessionId: string
    title: string
  }
export type Text = (en: string, fr: string) => string

export function PasswordSettings({ owner, fr }: Props) {
  const [open, show] = useState(false)
  return (
    <div className="ob-pw ob-pw-banner" data-ob-ui-protected="true">
      <div>
        <strong>{fr ? "Mots de passe" : "Passwords"}</strong>
        <p>
          {fr
            ? "Coffre personnel, Bitwarden et 1Password"
            : "Personal vault, Bitwarden and 1Password"}
        </p>
      </div>
      <button type="button" onClick={(e) => e.isTrusted && show(true)}>
        {fr ? "Gérer les mots de passe" : "Manage passwords"}
      </button>
      {open && (
        <PasswordDialog
          key={owner}
          owner={owner}
          fr={fr}
          close={() => show(false)}
        />
      )}
    </div>
  )
}

export function PasswordRequest({
  owner,
  fr,
  sessionId,
  title,
  subscribe,
  reconnects,
}: RequestProps) {
  const [pending, set] = useState<Ticket>()
  const [opened, open] = useState("")
  const [receipt, note] = useState("")
  useEffect(() => {
    void reconnects
    let seq = 0
    const check = async () => {
      const current = ++seq
      try {
        const result = await api<{ owner: string; ticket: Ticket | null }>(
          "pending",
        )
        if (seq !== current) return
        const ticket = result.ticket
        set(
          result.owner === owner &&
            ticket?.sessionId === sessionId &&
            ticket.expiresAt > Date.now()
            ? ticket
            : undefined,
        )
      } catch {
        if (seq === current) set(undefined)
      }
    }
    void check()
    const off = subscribe((event) => {
      if (event.type === "password.changed") void check()
    })
    const visible = () => {
      if (!document.hidden) void check()
    }
    const poll = setInterval(visible, 20000)
    document.addEventListener("visibilitychange", visible)
    return () => {
      seq++
      off()
      clearInterval(poll)
      document.removeEventListener("visibilitychange", visible)
    }
  }, [owner, sessionId, subscribe, reconnects])
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(
      () => set(undefined),
      Math.max(0, pending.expiresAt - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [pending])
  useEffect(() => {
    if (!receipt) return
    const timer = setTimeout(() => note(""), 6500)
    return () => clearTimeout(timer)
  }, [receipt])
  if (!pending || pending.sessionId !== sessionId)
    return receipt ? (
      <output data-ob-ui-protected="true" className="ob-pw ob-pw-banner">
        {receipt}
      </output>
    ) : null
  const decline = () => {
    open("")
    void api("deny", { id: pending.id, sessionId }).then(
      () => set((row) => (row?.id === pending.id ? undefined : row)),
      () => note(fr ? "Refus non confirmé." : "Could not confirm denial."),
    )
  }
  return (
    <div
      data-ob-ui-protected="true"
      data-ob-secret=""
      className="ob-pw ob-pw-banner"
    >
      <div>
        <strong>{fr ? "Demande de mot de passe" : "Password requested"}</strong>
        <p>
          <bdi>{pending.origin}</bdi>
        </p>
        {receipt && <output>{receipt}</output>}
      </div>
      <button type="button" onClick={(e) => e.isTrusted && decline()}>
        {fr ? "Refuser" : "Deny"}
      </button>
      <button
        type="button"
        className="ob-pw-main"
        onClick={(e) => e.isTrusted && open(pending.id)}
      >
        {fr ? "Examiner" : "Review"}
      </button>
      {opened === pending.id && (
        <PasswordDialog
          key={pending.id}
          owner={owner}
          fr={fr}
          ticket={pending}
          title={title}
          close={decline}
          sent={(message) => {
            open("")
            note(message)
            set((row) => (row?.id === pending.id ? undefined : row))
          }}
        />
      )}
    </div>
  )
}

type ModalProps = Props & {
  ticket?: Ticket
  title?: string
  close: () => void
  sent?: (message: string) => void
}
// Another tab can log out or change the session cookie without remounting
// the application. Reuse the small owner-bearing response, never the full vault.
async function sameOwner(owner: string, signal: AbortSignal) {
  try {
    const data = await api<{ owner: string }>(
      "pending",
      undefined,
      AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    )
    return data.owner === owner
  } catch {
    return false
  }
}

function PasswordDialog({ owner, fr, ticket, title, close, sent }: ModalProps) {
  const t = useCallback<Text>((en, french) => (fr ? french : en), [fr])
  const label = useId()
  const [concealed, conceal] = useState(false)
  const [record, setRecord] = useState<RecordEnvelope | null>()
  const [vault, setVault] = useState<Unlocked>()
  const [selected, choose] = useState<Entry>()
  // Do not let a double click on an account also approve its disclosure.
  const [ready, arm] = useState<Entry>()
  useEffect(() => {
    arm(undefined)
    if (!selected) return
    const timer = setTimeout(() => arm(selected), 500)
    return () => clearTimeout(timer)
  }, [selected])
  const [editing, edit] = useState(!ticket)
  const [mode, view] = useState<EditorMode>("list")
  const importing = !!vault && editing && mode === "import"
  const personalImport = importing && !ticket
  const [busy, wait] = useState(false)
  const [error, fail] = useState("")
  const [expires] = useState(() =>
    Math.min(ticket?.expiresAt ?? Infinity, Date.now() + 300_000),
  )
  const [left, seconds] = useState(() =>
    Math.ceil((expires - Date.now()) / 1000),
  )
  const [life, hold] = useState(() => new AbortController())
  const master = useRef<HTMLInputElement>(null)
  const repeat = useRef<HTMLInputElement>(null)
  const lock = useRef(false)
  const alive = () => !life.signal.aborted && Date.now() < expires
  const lockedMessage = t(
    "Could not unlock this vault. Check your master password.",
    "Impossible de déverrouiller le coffre. Vérifiez le mot de passe principal.",
  )
  useEffect(() => {
    const life = new AbortController()
    hold(life)
    const timer = setInterval(
      () => seconds(Math.max(0, Math.ceil((expires - Date.now()) / 1000))),
      1000,
    )
    const stop = () => {
      life.abort()
      setVault(undefined)
      setRecord(undefined)
      choose(undefined)
      seconds(0)
    }
    let sequence = 0
    const check = async () => {
      const id = ++sequence
      if (document.hidden) {
        conceal(true)
        return
      }
      const valid = await sameOwner(owner, life.signal)
      if (life.signal.aborted || id !== sequence) return
      if (valid) conceal(false)
      else stop()
    }
    const review = setInterval(check, 10000)
    document.addEventListener("visibilitychange", check)
    window.addEventListener("focus", check)
    window.addEventListener("pagehide", stop)
    if (
      !window.isSecureContext ||
      !crypto.subtle ||
      window.top !== window.self
    ) {
      fail(
        fr
          ? "Ouvrez le tableau de bord directement en HTTPS."
          : "Open the dashboard directly over HTTPS.",
      )
    } else
      void loadVault(owner, life.signal).then(
        (value) => {
          if (!life.signal.aborted) setRecord(value)
        },
        () => {
          if (!life.signal.aborted)
            fail(fr ? "Coffre indisponible." : "Vault unavailable.")
        },
      )
    return () => {
      clearInterval(timer)
      clearInterval(review)
      life.abort()
      document.removeEventListener("visibilitychange", check)
      window.removeEventListener("focus", check)
      window.removeEventListener("pagehide", stop)
    }
  }, [owner, expires, fr])
  useEffect(() => {
    if (left <= 0) close()
  }, [left, close])
  useEffect(() => {
    if (record !== undefined) master.current?.focus()
  }, [record])

  async function access() {
    if (lock.current || record === undefined || !alive()) return
    const value = master.current?.value ?? ""
    if (
      !record &&
      (value.trim().length < 12 || value !== repeat.current?.value)
    ) {
      fail(
        t(
          "Use at least 12 characters and match both fields.",
          "Utilisez au moins 12 caractères et confirmez le même mot de passe.",
        ),
      )
      return
    }
    lock.current = true
    wait(true)
    fail("")
    if (master.current) master.current.value = ""
    if (repeat.current) repeat.current.value = ""
    try {
      let unlocked: Unlocked
      if (!record) {
        const fresh = await prepareSave(owner, [], null, value)
        if (!alive()) return
        await api("vault", fresh.payload, life.signal)
        unlocked = fresh.vault
      } else {
        unlocked = await unlock(owner, value, record)
      }
      if (!alive()) return
      const valid = await sameOwner(owner, life.signal)
      if (!alive()) return
      if (valid) setVault(unlocked)
      else close()
    } catch {
      fail(
        record
          ? lockedMessage
          : t(
              "Could not create the vault. Reopen to check its status.",
              "Création impossible. Rouvrez le coffre pour vérifier.",
            ),
      )
      master.current?.focus()
    } finally {
      lock.current = false
      wait(false)
    }
  }
  async function send() {
    if (
      lock.current ||
      !vault ||
      !selected ||
      ready !== selected ||
      !ticket ||
      !alive() ||
      document.hidden
    )
      return
    lock.current = true
    wait(true)
    fail("")
    try {
      const payload = await prepareSend(vault, ticket, selected)
      if (!alive() || document.hidden) throw new Error()
      await api("send", payload, life.signal)
      sent?.(
        t("Released to the waiting CLI.", "Transmis à la commande en attente."),
      )
    } catch {
      sent?.(
        t(
          "Delivery unconfirmed. Do not retry.",
          "Envoi non confirmé. Ne réessayez pas.",
        ),
      )
    }
  }
  const countdown = (
    <span>
      {t("Locks in", "Verrouillage dans")} {Math.floor(left / 60)}:
      {String(left % 60).padStart(2, "0")}
    </span>
  )
  const closeLabel = t("Close and lock", "Fermer et verrouiller")
  const matching =
    vault && ticket
      ? (accountsBySite(vault.entries, ticket.origin).get(ticket.origin) ?? [])
      : []
  return (
    <AccessibleDialog
      open
      onClose={close}
      aria-labelledby={label}
      uiProtected
      suspendEscape={busy}
      slotProps={{
        paper: {
          style: {
            width: importing ? "590px" : "510px",
            maxWidth: "calc(100vw - 24px)",
            maxHeight: "calc(100dvh - 32px)",
            margin: 0,
            borderRadius: 18,
            background: "var(--ob-surface)",
            color: "var(--ob-text)",
          },
        },
      }}
    >
      {!personalImport && (
        <DialogTitle id={label}>
          {ticket
            ? t("Share one login", "Partager un identifiant")
            : t("Passwords", "Mots de passe")}
        </DialogTitle>
      )}
      <DialogContent className={importing ? "ob-pw-import-content" : undefined}>
        <div
          className="ob-pw ob-pw-panel"
          style={concealed ? { visibility: "hidden" } : undefined}
          data-ob-secret=""
          data-ob-ui-protected="true"
          data-ob-ui-sensitive="true"
        >
          {personalImport ? (
            <header className="ob-pw-import-head">
              <span className="ob-pw-emblem">
                <VpnKeyIcon />
              </span>
              <div>
                <h2 id={label}>{t("Import logins", "Importer des comptes")}</h2>
                <div className="ob-pw-context">
                  <span>{t("Personal vault", "Coffre personnel")}</span>
                  <span>
                    <LockIcon width={14} height={14} />
                    {countdown}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="ob-pw-icon"
                onClick={close}
                aria-label={closeLabel}
                title={closeLabel}
              >
                <CloseIcon />
              </button>
            </header>
          ) : (
            <div className="ob-pw-head">
              <div>
                {ticket ? (
                  <>
                    <strong>
                      <bdi>{ticket.origin}</bdi>
                    </strong>
                    <p>
                      <bdi>{title}</bdi> · {ticket.sessionId}
                    </p>
                  </>
                ) : (
                  t("Personal vault", "Coffre personnel")
                )}
              </div>
              {countdown}
            </div>
          )}
          {ticket && (
            <div className="ob-pw-warning">
              {t(
                "The desktop requests a username and password in plain text. The agent, its model provider and tool history may keep or reuse them. The site and chat are supplied by the caller. Only approve a request you recognize.",
                "Le bureau demande un nom d’utilisateur et un mot de passe en clair. L’agent, son fournisseur de modèle et l’historique des outils peuvent les conserver ou les réutiliser. Le demandeur indique le site et la conversation. Vérifiez la demande avant de l’accepter.",
              )}
            </div>
          )}
          {error && <p role="alert">{error}</p>}
          {!vault && record !== undefined && (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (e.isTrusted) void access()
              }}
            >
              <p>
                {record
                  ? t(
                      "Unlock for this request only. Use your Open-bot master password.",
                      "Utilisez votre mot de passe principal Open-bot pour cette ouverture uniquement.",
                    )
                  : t(
                      "Create a separate Open-bot master password of at least 12 characters. If you forget it, saved logins cannot be recovered.",
                      "Créez un mot de passe principal Open-bot distinct d’au moins 12 caractères. En cas d’oubli, vos identifiants seront irrécupérables.",
                    )}
              </p>
              <p>
                {t(
                  "Never enter your Bitwarden or 1Password master password here.",
                  "Ne saisissez jamais le mot de passe principal de Bitwarden ou de 1Password ici.",
                )}
              </p>
              <label>
                {t(
                  "Open-bot master password",
                  "Mot de passe principal Open-bot",
                )}
                <input
                  type="password"
                  autoComplete="new-password"
                  ref={master}
                  required
                  maxLength={1024}
                />
              </label>
              {!record && (
                <label>
                  {t(
                    "Confirm master password",
                    "Confirmer le mot de passe principal",
                  )}
                  <input
                    type="password"
                    autoComplete="new-password"
                    ref={repeat}
                    required
                    maxLength={1024}
                  />
                </label>
              )}
              <button type="submit" className="ob-pw-main" disabled={busy}>
                {record
                  ? t("Unlock", "Déverrouiller")
                  : t("Create vault", "Créer le coffre")}
              </button>
            </form>
          )}
          {vault &&
            (editing ? (
              <VaultEditor
                mode={mode}
                view={view}
                vault={vault}
                setVault={setVault}
                t={t}
                life={life}
                expires={expires}
                origin={ticket?.origin}
                done={ticket ? () => edit(false) : undefined}
              />
            ) : ticket && selected ? (
              <div className="ob-pw-section">
                <span>{t("Selected account", "Compte sélectionné")}</span>
                <strong>
                  <bdi>{selected.username}</bdi>
                </strong>
                <p>
                  {t(
                    "One delivery to the waiting command. This cannot be undone.",
                    "Un seul envoi à la commande en attente. Cette action est irréversible.",
                  )}
                </p>
                <button
                  type="button"
                  className="ob-pw-main"
                  disabled={busy || ready !== selected}
                  onClick={(e) => e.isTrusted && void send()}
                >
                  {t(
                    "Send username and password once",
                    "Envoyer une seule fois",
                  )}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => choose(undefined)}
                >
                  {t("Choose another account", "Choisir un autre compte")}
                </button>
              </div>
            ) : (
              ticket && (
                <>
                  <strong>
                    {t("Matching accounts", "Comptes correspondants")}
                  </strong>
                  {!matching.length && (
                    <p>
                      {t(
                        "No saved login matches this exact site.",
                        "Aucun compte enregistré pour ce site précis.",
                      )}
                    </p>
                  )}
                  {matching.map(({ entry, isDefault }) => (
                    <button
                      type="button"
                      key={entry.username}
                      onClick={(e) => e.isTrusted && choose(entry)}
                    >
                      <AccountLabel
                        username={entry.username}
                        isDefault={isDefault}
                        t={t}
                      />
                    </button>
                  ))}
                  <button type="button" onClick={() => edit(true)}>
                    {t(
                      "Manage or import logins",
                      "Gérer ou importer des comptes",
                    )}
                  </button>
                  <LiveSource
                    t={t}
                    ticket={ticket}
                    vault={vault}
                    choose={choose}
                  />
                </>
              )
            ))}
          {!personalImport && (
            <button type="button" onClick={close} disabled={busy}>
              {ticket ? t("Deny request", "Refuser la demande") : closeLabel}
            </button>
          )}
        </div>
      </DialogContent>
    </AccessibleDialog>
  )
}
