import { useRef, useState } from "react"
import {
  siteOrigin,
  validPair,
} from "../../../control/src/password-manager/protocol"
import { api, prepareSave, type Entry, type Unlocked } from "./vault"
import { readLogins, importLimit } from "./imports"
import type { Text } from "./PasswordManager"

type Props = {
  vault: Unlocked
  setVault: (value: Unlocked) => void
  t: Text
  life: AbortController
  expires: number
  origin?: string
  done?: () => void
}
type Mode = "list" | "edit" | "delete" | "import" | "rotate"

export function VaultEditor({
  vault,
  setVault,
  t,
  life,
  expires,
  origin,
  done,
}: Props) {
  const [mode, view] = useState<Mode>("list")
  const [idx, index] = useState(-1)
  const [filter, search] = useState("")
  const [busy, wait] = useState(false)
  const [message, note] = useState("")
  const [candidates, show] = useState<Entry[]>([])
  const [chosen, select] = useState(new Set<number>())
  const lock = useRef(false)
  const site = useRef<HTMLInputElement>(null)
  const user = useRef<HTMLInputElement>(null)
  const pass = useRef<HTMLInputElement>(null)
  const confirm = useRef<HTMLInputElement>(null)
  const { entries } = vault
  const current = entries[idx]
  function reset(mode: Mode = "list", i = -1) {
    note("")
    index(i)
    view(mode)
    show([])
    select(new Set())
    search("")
  }
  async function save(items: Entry[], master?: string) {
    if (
      new Set(items.map((item) => JSON.stringify([item.origin, item.username])))
        .size !== items.length
    ) {
      note(
        t(
          "Only one login per username and site. Edit the existing login or deselect the duplicate.",
          "Un seul compte par nom d’utilisateur et par site. Modifiez le compte existant ou décochez le doublon.",
        ),
      )
      return
    }
    if (items.length > 500) {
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
      reset()
      note(t("Saved.", "Enregistré."))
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
    const next = entries.slice()
    next[idx < 0 ? entries.length : idx] = { origin: target, ...item }
    void save(next)
  }
  async function read(file: File) {
    note("")
    show([])
    select(new Set())
    wait(true)
    try {
      if (file.size > importLimit) throw new Error()
      const data = new TextDecoder("utf-8", { fatal: true }).decode(
        await file.arrayBuffer(),
      )
      const items = readLogins(data).filter(
        (i) => !origin || origin === i.origin,
      )
      if (!items.length) throw new Error()
      show(items)
    } catch {
      note(
        t(
          "Use a supported UTF-8 file up to 4 MB with matching HTTPS logins.",
          "Choisissez un fichier UTF-8 compatible de 4 Mo maximum avec des comptes HTTPS correspondants.",
        ),
      )
    } finally {
      wait(false)
    }
  }
  const list = mode === "import" ? candidates : entries
  const matches = list
    .map((entry, i) => ({ entry, i }))
    .filter(
      ({ entry }) =>
        (!origin || entry.origin === origin) &&
        (entry.origin + " " + entry.username)
          .toLowerCase()
          .includes(filter.trim().toLowerCase()),
    )
  return (
    <>
      {message && <output>{message}</output>}
      {mode === "list" && (
        <div className="ob-pw-actions">
          <button
            type="button"
            className="ob-pw-main"
            onClick={() => reset("edit")}
          >
            {t("Add login", "Ajouter un compte")}
          </button>
          <button type="button" onClick={() => reset("import")}>
            {t("Import", "Importer")}
          </button>
          {!origin && (
            <button type="button" onClick={() => reset("rotate")}>
              {t("Change master password", "Changer le mot de passe principal")}
            </button>
          )}
        </div>
      )}
      {mode === "import" && (
        <>
          <strong>{t("Import selected logins", "Importer des comptes")}</strong>
          <p>
            {t(
              "Choose an unencrypted Bitwarden JSON or CSV file, or 1Password CSV. Your browser reads it locally. Only selected HTTPS logins are saved. Use Bitwarden JSON for multiple sites. Ambiguous CSV addresses are skipped. Securely remove the unencrypted file afterward.",
              "Choisissez un fichier JSON ou CSV Bitwarden non chiffré ou un CSV 1Password. Lecture locale dans le navigateur. Seuls les comptes HTTPS choisis seront enregistrés. Pour plusieurs sites, utilisez le JSON de Bitwarden. Les adresses CSV ambiguës sont ignorées. Supprimez ensuite le fichier non chiffré de façon sécurisée.",
            )}
          </p>
          <label>
            {t("Local export", "Exportation locale")}
            <input
              type="file"
              accept=".csv,.json"
              disabled={busy}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0]
                e.currentTarget.value = ""
                if (file) void read(file)
              }}
            />
          </label>
        </>
      )}
      {(mode === "list" || mode === "import") && (
        <>
          {list.length > 3 && (
            <label>
              {t("Find an account", "Rechercher un compte")}
              <input
                type="search"
                autoComplete="off"
                value={filter}
                onChange={(e) => search(e.currentTarget.value)}
              />
            </label>
          )}
          {!matches.length && mode === "list" && (
            <p>{t("No matching logins yet.", "Aucun compte correspondant.")}</p>
          )}
          {!!matches.length && (
            <div className="ob-pw-list">
              {matches.map(({ entry, i }) => {
                const label = (
                  <span key={i}>
                    <strong>
                      <bdi>{entry.origin}</bdi>
                    </strong>
                    <br />
                    <bdi>{entry.username}</bdi>
                  </span>
                )
                return mode === "import" ? (
                  <label key={i} className="ob-pw-row">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={chosen.has(i)}
                      onChange={(e) => {
                        const next = new Set(chosen)
                        if (e.currentTarget.checked) next.add(i)
                        else next.delete(i)
                        select(next)
                      }}
                    />
                    {label}
                  </label>
                ) : (
                  <div className="ob-pw-row" key={i}>
                    {label}
                    <button type="button" onClick={() => reset("edit", i)}>
                      {t("Edit", "Modifier")}
                    </button>
                    <button type="button" onClick={() => reset("delete", i)}>
                      {t("Delete", "Supprimer")}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
          {mode === "import" && (
            <button
              type="button"
              className="ob-pw-main"
              disabled={!chosen.size || busy}
              onClick={(e) => {
                if (e.isTrusted)
                  void save([
                    ...entries,
                    ...candidates.filter((_, i) => chosen.has(i)),
                  ])
              }}
            >
              {t("Import selected", "Importer la sélection")} ({chosen.size})
            </button>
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
                  defaultValue={origin ?? current?.origin}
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
