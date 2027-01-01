import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowBackIcon,
  CheckCircleIcon,
  CloseIcon,
  DescriptionIcon,
  SearchIcon,
  SecurityIcon,
} from "../icons"
import {
  type ImportRow,
  importRows,
  isChosen,
  reviewSelection,
  type Selection,
  vaultLimit,
} from "./import-selection"
import { importLimit, readLogins } from "./imports"
import type { Text } from "./PasswordManager"
import type { Entry } from "./vault"

type Props = {
  t: Text
  entries: Entry[]
  origin?: string
  life: AbortController
  expires: number
  saving: boolean
  message: string
  note: (message: string) => void
  back: () => void
  save: (items: Entry[]) => void
}

export function ImportLogins({
  t,
  entries,
  origin,
  life,
  expires,
  saving,
  message,
  note,
  back,
  save,
}: Props) {
  const [source, setSource] = useState<{ name: string; rows: ImportRow[] }>()
  const [reading, setReading] = useState(false)
  const [filter, search] = useState("")
  const [chosen, select] = useState<Selection>(new Map())
  const [selectedOnly, showSelected] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const query = useRef<HTMLInputElement>(null)
  const submit = useRef<HTMLButtonElement>(null)
  const results = useRef<HTMLElement>(null)
  const error = useRef<HTMLParagraphElement>(null)
  const busy = reading || saving
  const capacity = vaultLimit - entries.length
  const {
    visible,
    add,
    clear,
    visibleChosen,
    remaining,
    overLimit,
    toggleMatches,
  } = useMemo(
    () =>
      reviewSelection(
        source?.rows ?? [],
        chosen,
        filter,
        selectedOnly,
        capacity,
      ),
    [source, chosen, filter, selectedOnly, capacity],
  )

  useEffect(() => {
    if (!reading) picker.current?.focus()
  }, [reading])
  useEffect(() => {
    if (message) error.current?.scrollIntoView({ block: "nearest" })
  }, [message])
  function setSearch(value: string) {
    search(value)
    if (results.current) results.current.scrollTop = 0
  }
  function switchList(selected: boolean) {
    showSelected(selected)
    setSearch("")
  }
  const update = useCallback(
    (next: Selection) => {
      note("")
      select(next)
    },
    [note],
  )
  async function read(file: File) {
    if (busy || life.signal.aborted || Date.now() >= expires) return
    setSource(undefined)
    switchList(false)
    update(new Map())
    setReading(true)
    try {
      if (file.size > importLimit) {
        note(
          t(
            "Choose a file up to 4 MB.",
            "Choisissez un fichier de 4 Mo maximum.",
          ),
        )
        return
      }
      const buffer = await file.arrayBuffer()
      if (life.signal.aborted || Date.now() >= expires) return
      const data = new TextDecoder("utf-8", { fatal: true }).decode(buffer)
      const items = readLogins(data).filter(
        (item) => !origin || item.origin === origin,
      )
      if (!items.length) {
        note(
          t(
            "No logins match the requested site.",
            "Aucun compte ne correspond au site demandé.",
          ),
        )
        return
      }
      setSource({ name: file.name, rows: importRows(entries, items) })
    } catch {
      note(
        t(
          "No usable logins found. Check the export format, UTF-8 encoding and HTTPS addresses.",
          "Aucun compte utilisable. Vérifiez le format, l’encodage UTF-8 et les adresses HTTPS.",
        ),
      )
    } finally {
      setReading(false)
    }
  }
  const fileLabel = source
    ? t("Change", "Changer")
    : t("Choose a file", "Choisir un fichier")
  const searchLabel = t(
    "Search by site or username",
    "Rechercher un site ou un identifiant",
  )
  const count = source?.rows.length ?? 0
  const filtered = !!filter.trim()
  const hiddenCount = chosen.size - visibleChosen
  return (
    <>
      {origin && <strong>{t("Import logins", "Importer des comptes")}</strong>}
      <div className={source ? "ob-pw-source" : "ob-pw-choose"}>
        {source ? (
          <>
            <CheckCircleIcon />
            <div>
              <bdi>{source.name}</bdi>
              <p>
                {count}{" "}
                {count === 1
                  ? t("HTTPS login", "compte HTTPS")
                  : t("HTTPS logins", "comptes HTTPS")}
              </p>
            </div>
          </>
        ) : (
          <>
            <DescriptionIcon width={36} height={36} />
            <strong>
              {t(
                "Choose an unencrypted export",
                "Choisissez un export non chiffré",
              )}
            </strong>
            <p>
              Bitwarden (JSON, CSV) · 1Password (CSV)
              <br />
              UTF-8 · {t("Up to 4 MB", "4 Mo maximum")}
            </p>
          </>
        )}
        <label className="ob-pw-file">
          {reading ? t("Reading…", "Lecture…") : fileLabel}
          <input
            ref={picker}
            aria-label={
              source ? t("Change file", "Changer de fichier") : fileLabel
            }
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
      </div>
      {!source && (
        <p>
          {t(
            "For logins with multiple sites, use Bitwarden JSON. Ambiguous CSV addresses are skipped.",
            "Pour un compte lié à plusieurs sites, utilisez le JSON de Bitwarden. Les adresses CSV ambiguës sont ignorées.",
          )}
        </p>
      )}
      {source && (
        <>
          <div className="ob-pw-search">
            <SearchIcon width={20} height={20} />
            <input
              ref={query}
              type="search"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              value={filter}
              aria-label={searchLabel}
              placeholder={t("Site or username", "Site ou identifiant")}
              onChange={(e) => setSearch(e.currentTarget.value)}
            />
            {filter && (
              <button
                className="ob-pw-icon"
                type="button"
                aria-label={t("Clear search", "Effacer la recherche")}
                disabled={busy}
                onClick={() => {
                  setSearch("")
                  query.current?.focus()
                }}
              >
                <CloseIcon width={18} height={18} />
              </button>
            )}
          </div>
          <div className="ob-pw-tools">
            <button
              type="button"
              aria-pressed={!selectedOnly}
              disabled={busy}
              onClick={() => switchList(false)}
            >
              {filtered && !selectedOnly
                ? t("Results", "Résultats")
                : t("All", "Tous")}{" "}
              <span>{!selectedOnly ? visible.length : count}</span>
            </button>
            <button
              type="button"
              aria-pressed={selectedOnly}
              disabled={busy}
              onClick={() => switchList(true)}
            >
              {t("Selected", "Sélection")} <span>{chosen.size}</span>
            </button>
            {(clear || add.length > 0) && (
              <button
                type="button"
                className="ob-pw-bulk"
                disabled={busy || overLimit}
                onClick={() => update(toggleMatches())}
              >
                {clear
                  ? t(`Clear ${visibleChosen}`, `Décocher ${visibleChosen}`)
                  : t(`Select ${add.length}`, `Cocher ${add.length}`)}
              </button>
            )}
          </div>
          {(overLimit || remaining <= 0) && (
            <output>
              {remaining <= 0
                ? t(
                    "Vault limit reached (500 logins).",
                    "Limite du coffre atteinte (500 comptes).",
                  )
                : t(
                    `Space for ${remaining} more. Narrow your search to select in bulk.`,
                    `Il reste ${remaining} place${remaining > 1 ? "s" : ""}. Affinez votre recherche pour tout cocher.`,
                  )}
            </output>
          )}
          {chosen.size > 0 && (
            <button
              type="button"
              className="ob-pw-skip"
              disabled={busy}
              onClick={() => submit.current?.focus()}
            >
              {t("Jump to import", "Aller au bouton d’importation")}
            </button>
          )}
          <section
            className={count <= 3 ? "ob-pw-results ob-pw-few" : "ob-pw-results"}
            ref={results}
            aria-label={t("Logins to review", "Comptes à vérifier")}
          >
            {!visible.length && (
              <output>
                {filtered
                  ? t("No matching logins.", "Aucun compte correspondant.")
                  : t("No logins selected yet.", "Aucun compte sélectionné.")}
              </output>
            )}
            <LoginRows
              visible={visible}
              chosen={chosen}
              update={update}
              busy={busy}
              full={remaining <= 0}
              t={t}
            />
          </section>
        </>
      )}
      {hiddenCount > 0 && (
        <output>
          {hiddenCount === 1
            ? t(
                "1 selected login is hidden by the filter.",
                "Le filtre masque 1 compte sélectionné.",
              )
            : t(
                `The filter hides ${hiddenCount} selected logins.`,
                `Le filtre masque ${hiddenCount} comptes sélectionnés.`,
              )}
        </output>
      )}
      {message && (
        <p ref={error} role="alert">
          {message}
        </p>
      )}
      <p className="ob-pw-safety">
        <SecurityIcon width={18} height={18} />
        <span>
          {source
            ? t("Read locally.", "Lecture locale.")
            : t(
                "Your browser reads the file locally. Only selected HTTPS logins will be saved.",
                "Lecture locale dans le navigateur. Seuls les comptes HTTPS cochés seront enregistrés.",
              )}{" "}
          {t(
            "Securely delete the unencrypted file afterward.",
            "Effacez ensuite le fichier non chiffré de façon sécurisée.",
          )}
        </span>
      </p>
      <div className="ob-pw-import-actions">
        <button type="button" disabled={busy} onClick={back}>
          <ArrowBackIcon width={18} height={18} />
          {t("Back", "Retour")}
        </button>
        {source && (
          <button
            ref={submit}
            type="button"
            className="ob-pw-main"
            disabled={!chosen.size || busy}
            onClick={(e) => {
              if (e.isTrusted)
                save(
                  source.rows
                    .filter((row) => isChosen(row, chosen))
                    .map((row) => row.entry),
                )
            }}
          >
            {saving
              ? t("Importing…", "Importation…")
              : t("Import selected", "Importer la sélection")}{" "}
            ({chosen.size})
          </button>
        )}
      </div>
    </>
  )
}

// The lock countdown updates every second. Reuse the list until the query,
// selection or file changes, even for exports with thousands of accounts.
const LoginRows = memo(function LoginRows({
  visible,
  chosen,
  update,
  busy,
  full,
  t,
}: {
  visible: ImportRow[]
  chosen: Selection
  update: (next: Selection) => void
  busy: boolean
  full: boolean
  t: Text
}) {
  return visible.map((row) => {
    const checked = isChosen(row, chosen)
    const disabled =
      busy || row.saved || (!checked && (chosen.has(row.id) || full))
    return (
      <label key={row.index} className="ob-pw-row">
        <input
          type="checkbox"
          disabled={disabled}
          checked={checked}
          onChange={(e) => {
            const next = new Map(chosen)
            if (e.currentTarget.checked) next.set(row.id, row.index)
            else next.delete(row.id)
            update(next)
          }}
        />
        <span>
          <strong>
            <bdi>{row.entry.origin}</bdi>
          </strong>
          <bdi>{row.entry.username}</bdi>
          {row.saved ? (
            <small>{t("Already in vault", "Déjà dans le coffre")}</small>
          ) : (
            row.copies > 1 && (
              <small>
                {t("Duplicate", "Doublon")} {row.copy}/{row.copies} ·{" "}
                {t("Choose one copy", "Choisissez un exemplaire")}
              </small>
            )
          )}
        </span>
      </label>
    )
  })
})
