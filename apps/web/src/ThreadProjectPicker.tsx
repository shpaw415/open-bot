import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  fetchThreadVikingProject,
  setThreadVikingProject,
  type UserVikingProject,
} from "./api"

type FolderProject = {
  name: string
  project: {
    slug: string
    name: string
    role: string
    canWrite: boolean
    archived: boolean
  }
}

type Props = {
  /** Team project catalog, loaded once by the workspace (team mode only). */
  shared: boolean
  projects: UserVikingProject[]
  /** The thread whose binding is read and written; absent for a draft. */
  sessionId?: string
  /** Draft mode (no thread yet): the pick is kept by the caller and applied
   *  when the first send creates the session. */
  draftValue?: string
  onDraftChange?: (slug: string) => void
  /** Draft mode only: the project of the folder the draft is filed in. The
   *  thread inherits it at creation; the picker shows it, it sends nothing. */
  folderDefault?: { slug?: string; name: string; archived?: boolean } | null
  /** Copy for the "no project selected" option outside a project folder. */
  emptyLabel?: string
  /** Draft mode: keep the picker visible (with emptyLabel) even when no active
   *  projects exist, e.g. while clearing an archived folder project before Save. */
  keepWhenEmpty?: boolean
  disabled?: boolean
  subscribe: (fn: (event: { type?: string }) => void) => () => void
}

/** Select value that stands for "whatever this thread's folder is about". */
const FOLDER_VALUE = "__folder__"
/** Select value for no project (a thread outside any project folder). */
const ALL_VALUE = "__all__"
/** Select value while the initial thread binding is being loaded. */
const LOADING_VALUE = "__loading__"
/** Select value while the thread's binding could not be read. */
const UNKNOWN_VALUE = "__unknown__"

function projectAccessLabel(project: UserVikingProject): string {
  if (!project.canWrite) return "lecture seule"
  if (project.role === "admin") return "admin"
  if (project.role === "editor") return "éditeur"
  return "lecture seule"
}

export function ThreadProjectPicker({
  shared,
  projects,
  sessionId = "",
  draftValue = "",
  onDraftChange,
  folderDefault = null,
  emptyLabel = "Tous les projets accessibles",
  keepWhenEmpty = false,
  disabled = false,
  subscribe,
}: Props) {
  const [bound, setBound] = useState("")
  const [boundName, setBoundName] = useState("")
  const [inherited, setInherited] = useState(false)
  const [folder, setFolder] = useState<FolderProject | null>(null)
  const [loading, setLoading] = useState(Boolean(shared && sessionId))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  // A failed read leaves the current scope unknown: never show "all
  // projects" (or write) as if the binding had been read.
  const [loadFailed, setLoadFailed] = useState(false)
  // Loads and writes are sequenced apart on purpose: a write's own
  // threads.changed event starts a load, and that must never leave the
  // control stuck busy. Switching threads bumps both so an in-flight PUT
  // for the previous thread can never overwrite or lock the new one.
  const loadSeq = useRef(0)
  const writeSeq = useRef(0)
  const draft = !sessionId

  const loadBound = useCallback(async () => {
    const seq = ++loadSeq.current
    setError("")
    if (!sessionId) return
    try {
      const body = await fetchThreadVikingProject(sessionId)
      if (seq !== loadSeq.current) return
      setBound(body.project?.slug ?? "")
      setBoundName(body.project?.name ?? "")
      setInherited(Boolean(body.inherited))
      setFolder(body.folder ?? null)
      setLoadFailed(false)
      setLoading(false)
    } catch {
      if (seq !== loadSeq.current) return
      setBound("")
      setBoundName("")
      setInherited(false)
      setFolder(null)
      setLoadFailed(true)
      setLoading(false)
      setError("Impossible de lire la mémoire de projet")
    }
  }, [sessionId])

  useEffect(() => {
    loadSeq.current += 1
    writeSeq.current += 1
    setBound("")
    setBoundName("")
    setInherited(false)
    setFolder(null)
    setBusy(false)
    setLoadFailed(false)
    setError("")
    if (shared && sessionId) {
      setLoading(true)
      void loadBound()
    } else {
      setLoading(false)
    }
  }, [shared, loadBound, sessionId])

  useEffect(() => {
    if (!shared || !sessionId) return
    return subscribe((event) => {
      if (event.type === "team.changed" || event.type === "threads.changed")
        void loadBound()
    })
  }, [subscribe, loadBound, sessionId, shared])

  const effective = draft ? draftValue : bound
  // Always display the inherited *project* name (not the folder name) so draft
  // and existing threads speak the same language.
  const folderProjectName = draft
    ? (folderDefault?.name ?? "")
    : (folder?.project?.name ?? "")
  const folderProjectSlug = draft
    ? (folderDefault?.slug ?? "")
    : (folder?.project?.slug ?? "")
  const shown =
    !draft && loading
      ? LOADING_VALUE
      : !draft && loadFailed
        ? UNKNOWN_VALUE
        : draft
          ? draftValue && draftValue !== folderProjectSlug
            ? draftValue
            : folderProjectName
              ? FOLDER_VALUE
              : ALL_VALUE
          : inherited
            ? FOLDER_VALUE
            : bound || ALL_VALUE
  const activeProjects = projects.filter((p) => !p.archived)
  const selectedProject = projects.find((p) => p.slug === effective) ?? null
  const showArchivedBound =
    !loading &&
    !inherited &&
    Boolean(effective) &&
    !(draft && effective === folderProjectSlug) &&
    (!selectedProject || selectedProject.archived)

  const noChoices =
    !loading &&
    !loadFailed &&
    !effective &&
    !folderProjectName &&
    activeProjects.length === 0
  if (!shared || (draft && noChoices && !keepWhenEmpty)) return null

  const folderArchived = draft
    ? folderDefault?.archived
    : folder?.project?.archived
  const pick = (value: string) => {
    if (value === shown || value === UNKNOWN_VALUE || value === LOADING_VALUE) {
      return
    }
    if (draft) {
      onDraftChange?.(
        value === FOLDER_VALUE || value === ALL_VALUE ? "" : value,
      )
      return
    }
    const seq = ++writeSeq.current
    setBusy(true)
    setError("")
    void setThreadVikingProject(
      sessionId,
      value === FOLDER_VALUE || value === ALL_VALUE ? null : value,
    )
      .then(() => {
        // Re-read instead of trusting the echo: clearing returns to the
        // folder's project and only the GET knows the new effective state.
        if (seq === writeSeq.current) return loadBound()
      })
      .catch((caught: unknown) => {
        if (seq !== writeSeq.current) return
        setError(
          caught instanceof Error
            ? caught.message
            : "Impossible de modifier la mémoire de projet",
        )
      })
      .finally(() => {
        if (seq === writeSeq.current) setBusy(false)
      })
  }

  return (
    <>
      <div className="ob-blank-pick">
        <span className="ob-blank-pick-label">Mémoire de projet</span>
        <select
          name="thread-viking-project"
          aria-label="Mémoire de projet"
          value={shown}
          disabled={disabled || loading || busy || loadFailed || noChoices}
          onChange={(event) => pick(event.currentTarget.value)}
        >
          {[
            !draft && loading ? (
              <option key="loading" value={LOADING_VALUE}>
                Chargement…
              </option>
            ) : !draft && loadFailed ? (
              <option key="unknown" value={UNKNOWN_VALUE}>
                Mémoire indisponible
              </option>
            ) : noChoices ? (
              <option key="all" value={ALL_VALUE}>
                {draft ? emptyLabel : "Aucun projet actif"}
              </option>
            ) : folderProjectName ? (
              <option key="folder" value={FOLDER_VALUE}>
                {`Projet du dossier : ${folderProjectName}${folderArchived ? " (archivé · lecture seule)" : ""}`}
              </option>
            ) : (
              <option key="all" value={ALL_VALUE}>
                {emptyLabel}
              </option>
            ),
            ...(showArchivedBound
              ? [
                  <option key={`archived:${effective}`} value={effective}>
                    {`${selectedProject?.name || boundName || effective} (archivé · lecture seule)`}
                  </option>,
                ]
              : []),
            ...activeProjects
              .filter(
                (p) =>
                  !(
                    folderProjectSlug &&
                    p.slug === folderProjectSlug &&
                    (draft || inherited || bound !== folderProjectSlug)
                  ),
              )
              .map((p) => (
                <option key={p.id} value={p.slug}>
                  {`${p.name} (${projectAccessLabel(p)})`}
                </option>
              )),
          ]}
        </select>
      </div>
      {error ? (
        <Typography
          variant="caption"
          color="error"
          sx={{ display: "block", px: 1.5, pb: 0.75 }}
        >
          {error}
        </Typography>
      ) : null}
    </>
  )
}
