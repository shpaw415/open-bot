import { sourceText } from "./translate"
import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useRef, useState } from "react"
import {
  fetchThreadVikingProject,
  setThreadVikingProject,
  type ThreadProjectKind,
  type UserVikingProject,
} from "./api"

export const LOCAL_PROJECT_REF_PREFIX = "local:"

export function localProjectRef(id: string): string {
  return `${LOCAL_PROJECT_REF_PREFIX}${id}`
}

export function isLocalProjectRef(ref: string): boolean {
  return ref.startsWith(LOCAL_PROJECT_REF_PREFIX)
}

export type LocalProjectChoice = {
  id: string
  name: string
  path: string
  category?: "shared" | "plugins" | "general"
}

type FolderProject = {
  name: string
  project: {
    slug: string
    name: string
    kind?: ThreadProjectKind
    path?: string
    role: string | null
    canWrite: boolean
    archived: boolean
  }
}

type Props = {
  /** Team shared OpenViking is active (team projects selectable). */
  shared: boolean
  projects: UserVikingProject[]
  /** Local desktop projects (available in both solo and team mode). */
  localProjects?: LocalProjectChoice[]
  /** The thread whose binding is read and written; absent for a draft. */
  sessionId?: string
  /** Draft mode (no thread yet): the pick is kept by the caller and applied
   *  when the first send creates the session. */
  draftValue?: string
  /** Optional display name for a draftValue whose project left the catalog
   *  (e.g. a deleted local project still referenced by a folder). */
  draftFallbackName?: string
  onDraftChange?: (ref: string) => void
  /** Draft mode only: the project of the folder the draft is filed in. The
   *  thread inherits it at creation; the picker shows it, it sends nothing. */
  folderDefault?: {
    slug?: string
    name: string
    archived?: boolean
    kind?: ThreadProjectKind
    path?: string
  } | null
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

function projectAccessLabel(project: UserVikingProject, tr = sourceText): string {
  if (!project.canWrite) return tr("lecture seule")
  if (project.role === "admin") return "admin"
  if (project.role === "editor") return tr("éditeur")
  return tr("lecture seule")
}

export function compactHomePath(path: string): string {
  return path.replace(/^\/home\/agent(?=\/|$)/, "~")
}

function localProjectLabel(project: LocalProjectChoice, fr: boolean): string {
  const shortPath = compactHomePath(project.path)
  const kindTag = project.category === "plugins" ? (fr ? " · extension" : " · plugin") : ""
  return shortPath
    ? `${project.name}${kindTag} — ${shortPath}`
    : `${project.name}${kindTag}`
}

export function ThreadProjectPicker({
  shared,
  projects,
  localProjects = [],
  sessionId = "",
  draftValue = "",
  draftFallbackName = "",
  onDraftChange,
  folderDefault = null,
  emptyLabel: customEmptyLabel,
  keepWhenEmpty = false,
  disabled = false,
  subscribe,
}: Props) {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const emptyLabel = customEmptyLabel ?? (tr.fr ? "Aucun projet" : "No project")
  const selectId = useId()
  const hintId = useId()
  const errorId = useId()
  const [bound, setBound] = useState("")
  const [boundName, setBoundName] = useState("")
  const [boundKind, setBoundKind] = useState<ThreadProjectKind | null>(null)
  const [boundPath, setBoundPath] = useState("")
  const [inherited, setInherited] = useState(false)
  const [folder, setFolder] = useState<FolderProject | null>(null)
  const [loading, setLoading] = useState(Boolean(sessionId))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  // A failed read leaves the current scope unknown: never show "no project"
  // (or write) as if the binding had been read.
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
      const slug = body.project?.slug ?? ""
      setBound(slug)
      setBoundName(body.project?.name ?? "")
      setBoundKind(
        body.project?.kind ??
          (slug ? (isLocalProjectRef(slug) ? "local" : "team") : null),
      )
      setBoundPath(body.project?.path ?? "")
      setInherited(Boolean(body.inherited))
      setFolder(body.folder ?? null)
      setLoadFailed(false)
      setLoading(false)
    } catch {
      if (seq !== loadSeq.current) return
      setBound("")
      setBoundName("")
      setBoundKind(null)
      setBoundPath("")
      setInherited(false)
      setFolder(null)
      setLoadFailed(true)
      setLoading(false)
      setError(liveText.current.tr("Impossible de lire le projet associé"))
    }
  }, [liveText, sessionId])

  useEffect(() => {
    loadSeq.current += 1
    writeSeq.current += 1
    setBound("")
    setBoundName("")
    setBoundKind(null)
    setBoundPath("")
    setInherited(false)
    setFolder(null)
    setBusy(false)
    setLoadFailed(false)
    setError("")
    if (sessionId) {
      setLoading(true)
      void loadBound()
    } else {
      setLoading(false)
    }
  }, [loadBound, sessionId])

  useEffect(() => {
    if (!sessionId) return
    return subscribe((event) => {
      if (
        event.type === "team.changed" ||
        event.type === "threads.changed" ||
        event.type === "projects.changed"
      )
        void loadBound()
    })
  }, [subscribe, loadBound, sessionId])

  const effective = draft ? draftValue : bound
  // Always display the inherited *project* name (not the folder name) so draft
  // and existing threads speak the same language.
  const folderProjectName = draft
    ? (folderDefault?.name ?? "")
    : (folder?.project?.name ?? "")
  const folderProjectSlug = draft
    ? (folderDefault?.slug ?? "")
    : (folder?.project?.slug ?? "")
  const folderProjectKind: ThreadProjectKind | undefined = draft
    ? (folderDefault?.kind ??
      (folderDefault?.slug
        ? isLocalProjectRef(folderDefault.slug)
          ? "local"
          : "team"
        : undefined))
    : (folder?.project?.kind ??
      (folder?.project?.slug
        ? isLocalProjectRef(folder.project.slug)
          ? "local"
          : "team"
        : undefined))
  const folderProjectPath = draft
    ? (folderDefault?.path ?? "")
    : (folder?.project?.path ?? "")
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

  const activeTeamProjects = shared ? projects.filter((p) => !p.archived) : []
  const selectedTeam = shared
    ? (projects.find((p) => p.slug === effective) ?? null)
    : null
  const selectedLocal =
    localProjects.find((p) => localProjectRef(p.id) === effective) ?? null
  const showArchivedBound =
    !loading &&
    !inherited &&
    Boolean(effective) &&
    !(draft && effective === folderProjectSlug) &&
    !selectedLocal &&
    (!selectedTeam || selectedTeam.archived)

  const hasAnyActiveChoice =
    activeTeamProjects.length > 0 || localProjects.length > 0
  const noChoices =
    !loading &&
    !loadFailed &&
    !effective &&
    !folderProjectName &&
    !hasAnyActiveChoice
  if (draft && noChoices && !keepWhenEmpty) return null
  if (!draft && noChoices && !keepWhenEmpty && !shared) return null

  const folderArchived = draft
    ? folderDefault?.archived
    : folder?.project?.archived

  const filteredTeam = activeTeamProjects.filter(
    (p) =>
      !(
        folderProjectSlug &&
        p.slug === folderProjectSlug &&
        (draft || inherited || bound !== folderProjectSlug)
      ),
  )
  const filteredLocal = localProjects.filter((p) => {
    const ref = localProjectRef(p.id)
    return !(
      folderProjectSlug &&
      ref === folderProjectSlug &&
      (draft || inherited || bound !== folderProjectSlug)
    )
  })
  // Keep optgroups whenever team mode (shared) is active and local projects
  // exist (or both groups exist), so local projects never appear unlabeled next
  // to a team folder default when the only team project is already inherited.
  const showGroups =
    (filteredTeam.length > 0 && filteredLocal.length > 0) ||
    (shared &&
      filteredLocal.length > 0 &&
      (projects.length > 0 || folderProjectKind === "team"))

  const effectiveKind: ThreadProjectKind | null =
    shown === FOLDER_VALUE
      ? (folderProjectKind ?? null)
      : selectedLocal
        ? "local"
        : selectedTeam
          ? "team"
          : boundKind
  const effectivePath =
    shown === FOLDER_VALUE
      ? folderProjectPath
      : selectedLocal
        ? selectedLocal.path
        : boundPath
  const detailHint =
    !loading && !loadFailed && shown !== ALL_VALUE && effectiveKind
      ? effectiveKind === "local"
        ? `${effectivePath ? `${compactHomePath(effectivePath)} · ` : ""}${tr("Projet local (mémoire personnelle)")}`
        : tr("Projet d’équipe · mémoire partagée et dossier synchronisé")
      : ""
  const describedBy =
    [busy || detailHint ? hintId : "", error ? errorId : ""]
      .filter(Boolean)
      .join(" ") || undefined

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
            : tr("Impossible de modifier le projet associé"),
        )
      })
      .finally(() => {
        if (seq === writeSeq.current) setBusy(false)
      })
  }

  return (
    <div className="ob-blank-pick-group">
      <div className="ob-blank-pick">
        <label htmlFor={selectId} className="ob-blank-pick-label">
          {tr("Projet")}
        </label>
        <select
          id={selectId}
          name="thread-viking-project"
          aria-describedby={describedBy}
          value={shown}
          disabled={disabled || loading || busy || loadFailed || noChoices}
          onChange={(event) => pick(event.currentTarget.value)}
        >
          {!draft && loading ? (
            <option key="loading" value={LOADING_VALUE}>
              {tr("Chargement…")}
            </option>
          ) : !draft && loadFailed ? (
            <option key="unknown" value={UNKNOWN_VALUE}>
              {tr("Projet indisponible")}
            </option>
          ) : noChoices ? (
            <option key="all" value={ALL_VALUE}>
              {draft ? emptyLabel : tr("Aucun projet disponible")}
            </option>
          ) : folderProjectName ? (
            <option key="folder" value={FOLDER_VALUE}>
              {tr("Projet du dossier : {0}{1}", folderProjectName, folderArchived ? tr.fr ? " (archivé · lecture seule)" : " (archived · read only)" : folderProjectKind === "local" ? " (local)" : shared ? tr.fr ? " (équipe)" : " (team)" : "")}
            </option>
          ) : (
            <option key="all" value={ALL_VALUE}>
              {emptyLabel}
            </option>
          )}
          {showArchivedBound ? (
            <option key={`archived:${effective}`} value={effective}>
              {isLocalProjectRef(effective)
                ? tr("{0} (local · supprimé)", boundName || draftFallbackName || effective)
                : tr("{0} (archivé · lecture seule)", selectedTeam?.name || boundName || draftFallbackName || effective)}
            </option>
          ) : null}
          {showGroups ? (
            <>
              {filteredTeam.length > 0 ? (
                <optgroup label={tr("Projets d’équipe")}>
                  {filteredTeam.map((p) => (
                    <option key={p.id} value={p.slug}>
                      {`${p.name} (${projectAccessLabel(p, tr)})`}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {filteredLocal.length > 0 ? (
                <optgroup label={tr("Projets locaux")}>
                  {filteredLocal.map((p) => (
                    <option key={p.id} value={localProjectRef(p.id)}>
                      {localProjectLabel(p, tr.fr)}
                    </option>
                  ))}
                </optgroup>
              ) : null}
            </>
          ) : (
            <>
              {filteredTeam.map((p) => (
                <option key={p.id} value={p.slug}>
                  {`${p.name} (${projectAccessLabel(p, tr)})`}
                </option>
              ))}
              {filteredLocal.map((p) => (
                <option key={p.id} value={localProjectRef(p.id)}>
                  {localProjectLabel(p, tr.fr)}
                </option>
              ))}
            </>
          )}
        </select>
      </div>
      {busy ? (
        <Typography
          id={hintId}
          variant="caption"
          color="textSecondary"
          className="ob-project-pick-meta"
          aria-live="polite"
        >
          {tr("Enregistrement…")}
        </Typography>
      ) : detailHint ? (
        <Typography
          id={hintId}
          variant="caption"
          color="textSecondary"
          className="ob-project-pick-meta"
        >
          {detailHint}
        </Typography>
      ) : null}
      {error ? (
        <Typography
          id={errorId}
          role="alert"
          variant="caption"
          color="error"
          sx={{ display: "block", px: 1.5, pb: 0.75 }}
        >
          {error}
        </Typography>
      ) : null}
    </div>
  )
}
