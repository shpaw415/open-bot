import { useRef, useState } from "react"

export type Project = { id: string; slug: string; readOnly: boolean }
export type NoteRequest =
  | { path: "read"; id: string; name: string }
  | { path: "create"; id: string; name: string; text: string }

type Props = {
  projects: Project[]
  t: (en: string, fr: string) => string
  submit: (note: NoteRequest) => Promise<string>
}

export function TeamProjects({ projects, t, submit }: Props) {
  const [project, select] = useState(projects[0])
  const [name, setName] = useState("")
  const [text, setText] = useState("")
  const [reading, show] = useState<string>()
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
    setStatus("")
  }
  async function run(create: boolean) {
    if (lock.current || !valid || (create && blocked)) return
    lock.current = true
    setBusy(true)
    show(undefined)
    setStatus(t("Working…", "En cours…"))
    if (create) spent.current.add(key)
    try {
      const id = project.id
      const result = await submit(
        create
          ? { path: "create", id, name, text }
          : { path: "read", id, name },
      )
      if (create) {
        setText("")
        setStatus(t("Note created.", "Note créée."))
      } else {
        show(result)
        setStatus("")
      }
    } catch {
      if (create)
        setUncertain((previous) => [...previous, `${project.slug}/${name}`])
      setStatus(create ? "" : t("Note unavailable.", "Note indisponible."))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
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
                select(item)
              }}
            >
              {item.slug}
            </button>
          ))}
        </aside>
        <section className="team-notes">
          <h2>OpenViking · {project.slug}</h2>
          <p>
            {project.readOnly
              ? t("Read only", "Lecture seule")
              : t("Read and create notes", "Lire et créer des notes")}
          </p>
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
            onClick={() => void run(false)}
          >
            {t("Read note", "Lire la note")}
          </button>
          <output>{status}</output>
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
          {reading !== undefined && (
            <article>
              <p>{reading}</p>
            </article>
          )}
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
                onClick={() => void run(true)}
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
