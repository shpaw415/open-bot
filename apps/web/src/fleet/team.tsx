import { useRef, useState } from "react"

export type Project = {
  id: string
  slug: string
  readOnly: boolean
  files?: string[]
  discover?: boolean
}
export type ProjectRequest =
  | { path: "read" | "project-file"; id: string; name: string }
  | { path: "create"; id: string; name: string; text: string }

type Props = {
  projects: Project[]
  t: (en: string, fr: string) => string
  discover: (id: string, query: string) => Promise<string[]>
  submit: (note: ProjectRequest) => Promise<string>
}

export function TeamProjects({ projects, t, submit, discover }: Props) {
  const [project, select] = useState(projects[0])
  const [name, setName] = useState("")
  const [text, setText] = useState("")
  const [showFile, setShowFile] = useState(false)
  const [reading, show] = useState<{ name: string; text: string }>()
  const [query, setQuery] = useState("")
  const [matches, setMatches] = useState<string[]>()
  const invalidQuery =
    new TextEncoder().encode(query.trim()).length > 256 ||
    /[\p{Cc}\p{Zl}\p{Zp}\p{Surrogate}]/u.test(query.trim())
  const [status, setStatus] = useState("")
  const [uncertain, setUncertain] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const spent = useRef(new Set<string>())
  const key = JSON.stringify([project.id, name])
  const valid = /^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)
  const oversized = new TextEncoder().encode(text).length > 8192
  const blocked =
    project.readOnly || !text.trim() || oversized || spent.current.has(key)
  function clear() {
    show(undefined)
    setShowFile(false)
    setStatus("")
  }
  async function find() {
    if (!project.discover || lock.current || invalidQuery) return
    lock.current = true
    setBusy(true)
    setMatches(undefined)
    setShowFile(false)
    show(undefined)
    setStatus(t("Working…", "En cours…"))
    try {
      setMatches(await discover(project.id, query.trim()))
      setStatus("")
    } catch {
      setStatus(t("Notes unavailable.", "Notes indisponibles."))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  async function run(action: ProjectRequest["path"], selected?: string) {
    const create = action === "create"
    if (lock.current || (!selected && !valid) || (create && blocked)) return
    lock.current = true
    setBusy(true)
    setShowFile(action === "project-file")
    show(undefined)
    setStatus(t("Working…", "En cours…"))
    if (create) spent.current.add(key)
    try {
      const id = project.id
      const result = await submit(
        create
          ? { path: "create", id, name, text }
          : { path: action, id, name: selected ?? name },
      )
      if (create) {
        setMatches(undefined)
        setText("")
        setStatus(t("Note created.", "Note créée."))
      } else {
        show({ name: selected ?? name, text: result })
        setStatus("")
      }
    } catch {
      if (create)
        setUncertain((previous) => [...previous, `${project.slug}/${name}`])
      setStatus(
        create
          ? ""
          : action === "project-file"
            ? t(
                "File unavailable or changed.",
                "Fichier indisponible ou modifié.",
              )
            : t("Note unavailable.", "Note indisponible."),
      )
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const content = reading && (
    <article>
      <strong>{reading.name}</strong>
      <p>{reading.text}</p>
    </article>
  )
  return (
    <>
      <header>
        <h1>
          Open Bot <small>{t("Team projects", "Projets d’équipe")}</small>
        </h1>
      </header>
      <main>
        <aside className="threads">
          {projects.map((item) => (
            <button
              type="button"
              key={item.id}
              aria-pressed={item.id === project.id}
              disabled={busy}
              onClick={() => {
                if (item.id === project.id) return
                clear()
                setName("")
                setText("")
                setQuery("")
                setMatches(undefined)
                select(item)
              }}
            >
              {item.slug}
            </button>
          ))}
        </aside>
        <section className="team-notes">
          {project.files && (
            <>
              <h2>
                {t("Shared files", "Fichiers partagés")} · {project.slug}
              </h2>
              <div className="project-files">
                {project.files.map((file) => (
                  <button
                    type="button"
                    key={file}
                    disabled={busy}
                    onClick={() => void run("project-file", file)}
                  >
                    {file}
                  </button>
                ))}
              </div>
              {showFile && <output>{status}</output>}
              {showFile && content}
            </>
          )}
          <h2>OpenViking · {project.slug}</h2>
          <p>
            {project.readOnly
              ? t("Read only", "Lecture seule")
              : t("Read and create notes", "Lire et créer des notes")}
          </p>
          {project.discover && (
            <form
              className="note-search"
              onSubmit={(e) => {
                e.preventDefault()
                void find()
              }}
            >
              <input
                type="search"
                aria-label={t("Search notes", "Rechercher des notes")}
                placeholder={t(
                  "Search this project’s notes",
                  "Rechercher dans les notes du projet",
                )}
                disabled={busy}
                value={query}
                autoComplete="off"
                onChange={(e) => {
                  clear()
                  setQuery(e.target.value)
                  setMatches(undefined)
                }}
              />
              <button type="submit" disabled={busy || invalidQuery}>
                {query.trim()
                  ? t("Search", "Rechercher")
                  : t("Browse notes", "Parcourir les notes")}
              </button>
            </form>
          )}
          {invalidQuery && (
            <p role="alert">
              {t(
                "Use a single line of up to 256 bytes.",
                "Utilisez une seule ligne de 256 octets maximum.",
              )}
            </p>
          )}
          {matches &&
            (matches.length ? (
              <div className="note-results">
                {matches.map((item) => (
                  <button
                    key={item}
                    type="button"
                    disabled={busy}
                    onClick={() => void run("read", item)}
                  >
                    {item}
                  </button>
                ))}
              </div>
            ) : (
              <output>{t("No notes found.", "Aucune note trouvée.")}</output>
            ))}
          <label>
            {t("Note name", "Nom de la note")}
            <input
              value={name}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                clear()
                setName(e.target.value)
              }}
            />
          </label>
          {name && !valid && (
            <p role="alert">
              {t(
                "Use 1–63 characters. Start with a lowercase letter or digit. Use a–z, 0–9, hyphens and underscores.",
                "Utilisez 1 à 63 caractères. Commencez par une minuscule ou un chiffre. Utilisez a–z, 0–9, les tirets et les traits de soulignement.",
              )}
            </p>
          )}
          <button
            type="button"
            disabled={busy || !valid}
            onClick={() => void run("read")}
          >
            {t("Read note", "Lire la note")}
          </button>
          {!showFile && <output>{status}</output>}
          {uncertain.length > 0 && (
            <div role="alert">
              {t(
                "Creation unconfirmed. Read these notes and check with the operator.",
                "Création non confirmée. Lisez ces notes et vérifiez avec l’opérateur.",
              )}
              <ul>
                {uncertain.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </div>
          )}
          {!showFile && content}
          {!project.readOnly && (
            <>
              <label>
                {t("New note (8 KiB maximum)", "Nouvelle note (8 Kio maximum)")}
                <textarea
                  disabled={busy}
                  rows={5}
                  value={text}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setText(e.target.value)}
                />
              </label>
              {oversized && (
                <p role="alert">
                  {t("Note exceeds 8 KiB.", "La note dépasse 8 Kio.")}
                </p>
              )}
              <button
                type="button"
                disabled={busy || !valid || blocked}
                onClick={() => void run("create")}
              >
                {t("Create note", "Créer la note")}
              </button>
            </>
          )}
        </section>
      </main>
    </>
  )
}
