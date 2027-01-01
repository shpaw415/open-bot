import { useEffect, useRef, useState } from "react"
import {
  siteOrigin,
  validPair,
} from "../../../control/src/password-manager/protocol"
import { accountsBySite, makeDefault, saveAccount } from "./accounts"
import { ImportLogins } from "./ImportLogins"
import { loginId, vaultLimit } from "./import-selection"
import type { Text } from "./PasswordManager"
import { api, type Entry, prepareSave, type Unlocked } from "./vault"

type Props = {
  mode: EditorMode
  view: (mode: EditorMode) => void
  vault: Unlocked
  setVault: (value: Unlocked) => void
  t: Text
  life: AbortController
  expires: number
  origin?: string
  done?: () => void
}
export type EditorMode = "list" | "edit" | "delete" | "import" | "rotate"

export function AccountLabel({
  username,
  isDefault,
  t,
}: {
  username: string
  isDefault: boolean
  t: Text
}) {
  return (
    <span className="ob-pw-identity">
      <bdi>{username}</bdi>
      <span className={isDefault ? "ob-pw-default" : "ob-pw-secondary"}>
        {isDefault ? t("Default", "Par défaut") : t("Secondary", "Secondaire")}
      </span>
    </span>
  )
}

export function VaultEditor({
  mode,
  view,
  vault,
  setVault,
  t,
  life,
  expires,
  origin,
  done,
}: Props) {
  const [idx, index] = useState(-1)
  const [addSite, setAddSite] = useState<string>()
  const [filter, search] = useState("")
  const [busy, wait] = useState(false)
  const [message, note] = useState("")
  const importButton = useRef<HTMLButtonElement>(null)
  const previousMode = useRef(mode)
  useEffect(() => {
    if (previousMode.current === "import") importButton.current?.focus()
    previousMode.current = mode
  }, [mode])
  const lock = useRef(false)
  const site = useRef<HTMLInputElement>(null)
  const user = useRef<HTMLInputElement>(null)
  const pass = useRef<HTMLInputElement>(null)
  const confirm = useRef<HTMLInputElement>(null)
  const { entries } = vault
  const current = entries[idx]
  function reset(mode: EditorMode = "list", i = -1, website?: string) {
    note("")
    index(i)
    setAddSite(website)
    view(mode)
    search("")
  }
  async function save(items: Entry[], master?: string) {
    if (new Set(items.map(loginId)).size !== items.length) {
      note(
        t(
          "Only one login per username and site. Edit the existing login or deselect the duplicate.",
          "Un seul compte par nom d’utilisateur et par site. Modifiez le compte existant ou décochez le doublon.",
        ),
      )
      return
    }
    if (items.length > vaultLimit) {
      note(
        t(
          "Select fewer logins. The vault holds up to 500.",
          "Réduisez votre sélection. Le coffre accepte 500 comptes au maximum.",
        ),
      )
      return
    }
    if (lock.current || life.signal.aborted || Date.now() >= expires) return
    lock.current = true
    wait(true)
    note("")
    try {
      const prepared = await prepareSave(vault.owner, items, vault, master)
      if (life.signal.aborted || Date.now() >= expires) return
      await api("vault", prepared.payload, life.signal)
      setVault(prepared.vault)
      if (mode !== "list") reset()
      if (mode === "import") {
        const n = items.length - entries.length
        note(
          n === 1
            ? t("1 login imported.", "1 compte importé.")
            : t(`${n} logins imported.`, `${n} comptes importés.`),
        )
      } else {
        note(
          mode === "list"
            ? t("Default account updated.", "Compte par défaut mis à jour.")
            : t("Saved.", "Enregistré."),
        )
      }
      done?.()
    } catch {
      note(
        t(
          "Could not confirm the save. Reopen the vault to check for changes or reduce the selection.",
          "Enregistrement non confirmé. Rouvrez le coffre pour vérifier les changements ou réduisez la sélection.",
        ),
      )
    } finally {
      lock.current = false
      wait(false)
    }
  }
  function submit() {
    const password = pass.current?.value ?? ""
    if (mode === "rotate") {
      if (password.trim().length < 12 || password !== confirm.current?.value) {
        note(
          t(
            "Match both fields with at least 12 characters.",
            "Utilisez au moins 12 caractères identiques dans les deux champs.",
          ),
        )
        return
      }
      void save(entries, password)
      return
    }
    const target = siteOrigin(site.current?.value)
    const item = {
      username: user.current?.value ?? "",
      password:
        password ||
        (target === current?.origin ? current?.password : undefined) ||
        "",
    }
    if (!target || !validPair(item) || (origin && target !== origin)) {
      note(
        t(
          "Enter an HTTPS origin without a path, a username and a password.",
          "Saisissez une origine HTTPS sans chemin, un nom d’utilisateur et un mot de passe.",
        ),
      )
      return
    }
    void save(saveAccount(entries, idx, { origin: target, ...item }))
  }
  if (mode === "import") {
    return (
      <ImportLogins
        t={t}
        entries={entries}
        origin={origin}
        life={life}
        expires={expires}
        saving={busy}
        message={message}
        note={note}
        back={() => reset()}
        save={(selected) => void save([...entries, ...selected])}
      />
    )
  }
  const sites = accountsBySite(entries, origin, filter)
  const deleting =
    mode === "delete" && current ? sites.get(current.origin) : undefined
  const successor =
    deleting?.[0]?.index === idx ? deleting[1]?.entry : undefined
  return (
    <>
      {message && <output>{message}</output>}
      {mode === "list" && (
        <div className="ob-pw-actions">
          <button
            type="button"
            className="ob-pw-main"
            disabled={busy}
            onClick={() => reset("edit")}
          >
            {t("Add login", "Ajouter un compte")}
          </button>
          <button
            ref={importButton}
            type="button"
            disabled={busy}
            onClick={() => reset("import")}
          >
            {t("Import", "Importer")}
          </button>
          {!origin && (
            <button
              type="button"
              disabled={busy}
              onClick={() => reset("rotate")}
            >
              {t("Change master password", "Changer le mot de passe principal")}
            </button>
          )}
        </div>
      )}
      {mode === "list" && (
        <>
          {!!entries.length && (
            <p>
              {t(
                "The default appears first. You choose which account to share each time.",
                "Le compte par défaut apparaît en premier. Vous choisissez le compte à partager à chaque demande.",
              )}
            </p>
          )}
          {entries.length > 3 && (
            <label>
              {t("Find an account", "Rechercher un compte")}
              <input
                type="search"
                autoComplete="off"
                disabled={busy}
                value={filter}
                onChange={(e) => search(e.currentTarget.value)}
              />
            </label>
          )}
          {!sites.size && (
            <p>{t("No matching logins yet.", "Aucun compte correspondant.")}</p>
          )}
          {!!sites.size && (
            <div className="ob-pw-list">
              {Array.from(sites, ([website, accounts]) => (
                <section
                  className="ob-pw-site"
                  key={website}
                  aria-label={website}
                >
                  <div className="ob-pw-head">
                    <div>
                      <strong>
                        <bdi>{website}</bdi>
                      </strong>
                    </div>
                    {!origin && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => reset("edit", -1, website)}
                      >
                        {t("Add another login", "Ajouter un autre compte")}
                      </button>
                    )}
                  </div>
                  {accounts.map(({ entry, index: i, isDefault }) => (
                    <fieldset
                      className="ob-pw-account"
                      key={entry.username}
                      disabled={busy}
                    >
                      <legend>
                        <AccountLabel
                          username={entry.username}
                          isDefault={isDefault}
                          t={t}
                        />
                      </legend>
                      <div className="ob-pw-actions">
                        {!isDefault && (
                          <button
                            type="button"
                            onClick={(e) => {
                              if (e.isTrusted)
                                void save(makeDefault(entries, i))
                            }}
                          >
                            {t("Make default", "Définir par défaut")}
                          </button>
                        )}
                        <button type="button" onClick={() => reset("edit", i)}>
                          {t("Edit", "Modifier")}
                        </button>
                        <button
                          type="button"
                          onClick={() => reset("delete", i)}
                        >
                          {t("Delete", "Supprimer")}
                        </button>
                      </div>
                    </fieldset>
                  ))}
                </section>
              ))}
            </div>
          )}
        </>
      )}
      {mode === "delete" && current && (
        <>
          <strong>
            {t("Delete this login?", "Supprimer ce compte du coffre ?")}
          </strong>
          <p>
            <bdi>{current.origin}</bdi> · <bdi>{current.username}</bdi>
          </p>
          {successor && (
            <p>
              <bdi>{successor.username}</bdi>{" "}
              {t("will become the default.", "deviendra le compte par défaut.")}
            </p>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={(e) =>
              e.isTrusted && void save(entries.filter((_, i) => i !== idx))
            }
          >
            {t("Confirm deletion", "Confirmer la suppression")}
          </button>
        </>
      )}
      {(mode === "edit" || mode === "rotate") && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (e.isTrusted) submit()
          }}
        >
          {mode === "edit" ? (
            <>
              <label>
                {t("Website", "Site web")}
                <input
                  ref={site}
                  required
                  type="url"
                  autoComplete="off"
                  placeholder="https://example.com"
                  defaultValue={origin ?? current?.origin ?? addSite}
                  readOnly={!!origin}
                />
              </label>
              <label>
                {t("Username", "Nom d’utilisateur")}
                <input
                  ref={user}
                  required
                  autoComplete="off"
                  maxLength={512}
                  defaultValue={current?.username}
                />
              </label>
              <label>
                {t("Password", "Mot de passe")}
                <input
                  ref={pass}
                  required={!current}
                  maxLength={4096}
                  type="password"
                  autoComplete="new-password"
                  placeholder={
                    current
                      ? t(
                          "Leave blank to keep the password",
                          "Laisser vide pour conserver le mot de passe",
                        )
                      : ""
                  }
                />
              </label>
            </>
          ) : (
            <>
              <label>
                {t("New master password", "Nouveau mot de passe principal")}
                <input
                  ref={pass}
                  required
                  minLength={12}
                  maxLength={1024}
                  type="password"
                  autoComplete="new-password"
                />
              </label>
              <label>
                {t(
                  "Confirm master password",
                  "Confirmer le mot de passe principal",
                )}
                <input
                  ref={confirm}
                  required
                  maxLength={1024}
                  type="password"
                  autoComplete="new-password"
                />
              </label>
            </>
          )}
          <button type="submit" disabled={busy} className="ob-pw-main">
            {t("Save", "Enregistrer")}
          </button>
        </form>
      )}
      {(mode !== "list" || done) && (
        <button
          type="button"
          disabled={busy}
          onClick={() => (mode === "list" ? done?.() : reset())}
        >
          {t("Back", "Retour")}
        </button>
      )}
    </>
  )
}
