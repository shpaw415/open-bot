import { sourceText } from "../translate"
import { useDashboardText, useDashboardTextRef } from "../dashboard-language"
import { SelectedDestination } from "../dashboard-arrival"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import {
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "../AccessibleDialog"
import { api, ensureDesktopReady } from "../api"
import { patchSearch, searchParam, usePaneNav } from "../back-nav"
import type { EventStream } from "../hooks"
import {
  AddIcon,
  ContentCopyIcon,
  EditIcon,
  FolderIcon,
  RefreshIcon,
} from "../icons"
import { OPEN_PROJECT_EVENT, takePendingProject } from "../open-project"
import { configPath, PARAM_FILE, PARAM_PROJECT, workspacePath } from "../routes"
import { normalizeSearchText } from "../search"
import { Ide } from "./Ide"
import { groupProjects } from "./project-groups"
import type { ProjectInfo } from "./types"
import "./projects.css"

type Action =
  | { kind: "create" | "link" }
  | { kind: "rename" | "remove"; project: ProjectInfo }
const labels = {
  create: "Nouveau projet",
  link: "Lier un dossier",
  rename: "Renommer le projet",
  remove: "Retirer de la liste",
}
const frenchCategories = {
  all: "Tous",
  shared: "Partagés",
  general: "Généraux",
  plugins: "Extensions",
}


// Mirror the control plane's projectName, slugifyName and resolveCustomProjectPath.
export function projectDraft(name: string, folder: string, tr = sourceText) {
  const path = folder
    .trim()
    .replace(/^~\//, "/home/agent/")
    .replace(/\/+$/g, "")
  const display = name.trim().replace(/\s+/g, " ")
  const effective = display || path.split("/").pop() || ""
  const slug = effective
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "")
  const invalid =
    folder.trim() &&
    (!path.startsWith("/home/agent/") ||
      path.length > 256 ||
      path.includes("\\") ||
      path.includes("\0") ||
      path
        .slice(12)
        .split("/")
        .some((part) => !part || part === "." || part === ".."))
  return {
    name: display,
    path,
    slug,
    error: invalid
      ? tr("Indiquez un dossier sous /home/agent, par exemple ~/workspace/site.")
      : effective.length > 80
        ? tr("Choisissez un nom de 80 caractères maximum.")
        : effective && !slug
          ? tr("Le nom doit contenir une lettre de A à Z ou un chiffre.")
          : "",
  }
}

function ProjectDialog({
  action,
  projects,
  canCreateShared,
  close,
  commit,
}: {
  action: Action
  projects: ProjectInfo[]
  canCreateShared: boolean
  close: () => void
  commit: (project: ProjectInfo, action: Action) => void
}) {
  const { tr } = useDashboardText()
  const target = "project" in action ? action.project : null
  const link = action.kind === "link"
  const remove = action.kind === "remove"
  const create = action.kind === "create"
  const [name, setName] = useState(target?.name ?? "")
  const [folder, setFolder] = useState("")
  const [shared, setShared] = useState(false)
  const [visibility, setVisibility] = useState<"restricted" | "company">(
    "restricted",
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const heading = useId()
  const draft = projectDraft(name, folder, tr)
  const path =
    target?.path ??
    (link
      ? draft.path
      : draft.slug
        ? shared
          ? `/home/agent/workspace/shared/${draft.slug}`
          : `/home/agent/workspace/${draft.slug}`
        : "")
  const stale =
    target &&
    !projects.some(
      (p) =>
        p.id === target.id && p.name === target.name && p.path === target.path,
    )
  const problem = stale
    ? tr("Ce projet a changé. Fermez cette fenêtre et vérifiez la liste.")
    : remove
      ? ""
      : draft.error ||
        (projects.some((p) => p.id !== target?.id && p.path === path)
          ? tr("Ce dossier est déjà lié.")
          : !shared &&
              projects.some(
                (p) =>
                  !p.shared && p.id !== target?.id && p.name === draft.name,
              )
            ? tr("Ce nom est déjà utilisé.")
            : "")
  const disabled =
    busy ||
    !!problem ||
    (!remove &&
      (!draft.slug || (link && !draft.path) || draft.name === target?.name))
  async function submit() {
    if (disabled) return
    setError("")
    setBusy(true)
    try {
      const endpoint = target
        ? `/api/projects/${encodeURIComponent(target.id)}`
        : "/api/projects"
      if (remove && target) {
        await api(endpoint, { method: "DELETE" })
        commit(target, action)
      } else {
        if (!target && !(create && shared)) await ensureDesktopReady()
        const { project } = await api<{ project: ProjectInfo }>(endpoint, {
          method: target ? "PATCH" : "POST",
          body: JSON.stringify({
            name: draft.name,
            ...(link ? { path: draft.path } : {}),
            ...(create && shared ? { shared: true, visibility } : {}),
          }),
        })
        commit(project, action)
      }
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : tr("Opération non confirmée. Vérifiez la liste avant de réessayer."),
      )
      setBusy(false)
    }
  }
  return (
    <AccessibleDialog
      open
      aria-labelledby={heading}
      suspendEscape={busy}
      onClose={() => !busy && close()}
    >
      <DialogTitle id={heading}>{tr.fr ? labels[action.kind] : ({ create: "New project", link: "Link a folder", rename: "Rename project", remove: "Remove from list" })[action.kind]}</DialogTitle>
      <DialogContent>
        <form
          className="project-fields"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          {link && (
            <label>
              {tr("Dossier existant sur le bureau Open-bot")}
              <input
                required
                disabled={busy}
                value={folder}
                autoComplete="off"
                placeholder="~/workspace/mon-site"
                onChange={(e) => {
                  setFolder(e.currentTarget.value)
                  setError("")
                }}
              />
            </label>
          )}
          {!remove && (
            <label>
              {link ? tr("Nom du projet (facultatif)") : tr("Nom du projet")}
              <input
                required={!link}
                disabled={busy}
                value={name}
                autoComplete="off"
                placeholder={
                  link
                    ? draft.path.split("/").pop() || tr("Nom du dossier")
                    : tr("Mon application")
                }
                onChange={(e) => {
                  setName(e.currentTarget.value)
                  setError("")
                }}
              />
            </label>
          )}
          {create && canCreateShared && (
            <>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={shared}
                  onChange={(e) => setShared(e.currentTarget.checked)}
                />
                {tr("Partager avec l’équipe (dossier synchronisé sur les bureaux)")}
              </label>
              {shared && (
                <label>
                  {tr("Accès par défaut")}
                  <select
                    disabled={busy}
                    value={visibility}
                    onChange={(e) =>
                      setVisibility(
                        e.currentTarget.value === "company"
                          ? "company"
                          : "restricted",
                      )
                    }
                  >
                    <option value="restricted">
                      {tr("Restreint aux membres du projet")}
                    </option>
                    <option value="company">
                      {tr("Lecture pour toute l’entreprise")}
                    </option>
                  </select>
                </label>
              )}
            </>
          )}
          {remove ? (
            <p>
              {tr("« {0} » disparaîtra de la liste et des mentions @projects. Les fichiers restent dans ce dossier. Vous pourrez le lier à nouveau.", target?.name)}
            </p>
          ) : (
            <p>
              {target
                ? tr("Seul le nom affiché change. Le dossier reste à son emplacement actuel.")
                : link
                  ? tr("Le dossier doit déjà exister sous /home/agent. Sans nom, le projet reprend celui du dossier.")
                  : shared
                    ? tr("Crée un volume partagé synchronisé automatiquement sur le bureau de chaque utilisateur ayant accès (gérez les membres dans Paramètres → Projets d’équipe).")
                    : tr("Open-bot crée ce dossier sur le bureau ou utilise son contenu s’il existe déjà.")}
            </p>
          )}
          {!remove && (
            <button hidden type="submit" disabled={disabled}>
              {tr("Enregistrer")}
            </button>
          )}
          {path && <code>{path}</code>}
          {(problem || error) && (
            <Alert severity="error">{problem || error}</Alert>
          )}
        </form>
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={close}>
          {tr("Annuler")}
        </Button>
        <Button
          disabled={disabled}
          variant="contained"
          color={remove ? "error" : "primary"}
          onClick={() => void submit()}
        >
          {busy
            ? tr("En cours…")
            : remove
              ? tr.fr ? labels.remove : "Remove from list"
              : target
                ? tr("Enregistrer")
                : link
                  ? tr("Lier et ouvrir")
                  : tr("Créer et ouvrir")}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

function ProjectDesktop({
  children,
  name,
  onBack,
}: {
  children: ReactNode
  name: string
  onBack: () => void
}) {
  const { tr } = useDashboardText()
  const [attempt, retry] = useState(0)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    let current = true
    void ensureDesktopReady().then(
      () => current && setReady(true),
      (e) => {
        if (current) setError(e instanceof Error ? e.message : String(e))
      },
    )
    return () => {
      current = false
    }
  }, [attempt])
  if (ready) return children
  return (
    <div className="ob-scroll project-shelf">
      <h2>{name}</h2>
      {error ? (
        <>
          <p role="alert">{tr("Impossible de démarrer le bureau : ")}{error}</p>
          <Button onClick={() => {
            setError("")
            retry((n) => n + 1)
          }}>{tr("Réessayer")}</Button>
        </>
      ) : (
        <output>{tr("Démarrage du bureau pour ouvrir le projet…")}</output>
      )}
      <Button onClick={onBack}>{tr("Retour aux projets")}</Button>
    </div>
  )
}

export function Projects({
  subscribe,
  threadBar,
  onThreadDock,
}: {
  subscribe?: EventStream["subscribe"]
  threadBar?: ReactNode
  onThreadDock?: (el: HTMLDivElement | null) => void
}) {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const nav = usePaneNav()
  const { pushSearch, active, pathname } = nav
  const visible = pathname === workspacePath("projects")
  const id = visible ? searchParam(nav.search, PARAM_PROJECT) : ""
  const [projects, setProjects] = useState<ProjectInfo[] | null>(null)
  const [canCreateShared, setCanCreateShared] = useState(false)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState("")
  const [action, setAction] = useState<Action | null>(null)
  useEffect(() => {
    if (!visible || id) setAction(null)
  }, [visible, id])
  const categories = tr.fr ? frenchCategories : { all: "All", shared: "Shared", general: "General", plugins: "Plugins" }
  const collator = useMemo(() => new Intl.Collator(tr.locale, { numeric: true, sensitivity: "base" }), [tr.locale])
  const date = new Intl.DateTimeFormat(tr.locale, { dateStyle: "medium" })
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState<keyof typeof categories>("all")
  const [sort, setSort] = useState("recent")
  const generation = useRef(0)
  const latest = useRef(nav)
  latest.current = nav
  const load = useCallback(async () => {
    const request = ++generation.current
    setLoading(true)
    try {
      const body = await api<{
        projects: ProjectInfo[]
        canCreateShared?: boolean
      }>("/api/projects")
      if (request !== generation.current) return
      if (!Array.isArray(body.projects)) throw new Error(liveText.current.tr("Invalid project list"))
      setProjects(body.projects)
      setCanCreateShared(Boolean(body.canCreateShared))
      setFailed(false)
    } catch {
      if (request === generation.current) setFailed(true)
    } finally {
      if (request === generation.current) setLoading(false)
    }
  }, [liveText])
  useEffect(() => {
    if (!visible) return
    void load()
    const unsubscribe = subscribe?.((event) => {
      if (event.type === "projects.changed" || event.type === "team.changed") void load()
    })
    return () => {
      generation.current++
      unsubscribe?.()
    }
  }, [load, subscribe, visible])
  const open = useCallback(
    (projectId: string) =>
      pushSearch({ [PARAM_PROJECT]: projectId, [PARAM_FILE]: null }),
    [pushSearch],
  )
  useEffect(() => {
    if (!visible || !active) return
    function consume() {
      const pending = takePendingProject()
      if (pending) open(pending)
    }
    consume()
    window.addEventListener(OPEN_PROJECT_EVENT, consume)
    return () => window.removeEventListener(OPEN_PROJECT_EVENT, consume)
  }, [active, visible, open])

  // Keep an open editor alive if the registration disappears during a refresh.
  const selected = projects?.find((p) => p.id === id)
  const last = useRef<ProjectInfo | null>(null)
  useEffect(() => {
    if (selected) last.current = selected
    else if (last.current?.id !== id) last.current = null
  }, [id, selected])
  const editor = selected ?? (last.current?.id === id ? last.current : null)
  const deferred = useDeferredValue(query)
  const groups = useMemo(() => {
    const words = normalizeSearchText(deferred.trim()).split(/\s+/)
    const filtered = (projects ?? []).filter((p) => {
      const text = normalizeSearchText(
        `${p.name} ${p.path} ${p.path.replace(/^\/home\/agent\//, "~/")}`,
      )
      return words.every((w) => text.includes(w))
    })
    filtered.sort((a, b) =>
      sort === "name"
        ? collator.compare(a.name, b.name)
        : (a.createdAt - b.createdAt) * (sort === "recent" ? -1 : 1),
    )
    return groupProjects(filtered)
  }, [projects, sort, deferred, collator])
  const count =
    groups.shared.length + groups.general.length + groups.plugins.length
  function commit(project: ProjectInfo, change: Action) {
    generation.current++
    setProjects((old) => {
      const rest = (old ?? []).filter((p) => p.id !== project.id)
      return change.kind === "remove" ? rest : [...rest, project]
    })
    setAction(null)
    void load()
    if (change.kind === "remove")
      setNotice(
        tr("« {0} » retiré. Fichiers conservés dans {1}.", project.name, project.path),
      )
    else if (change.kind === "rename")
      setNotice(tr("Projet renommé : {0}.", project.name))
    else if (
      latest.current.pathname === workspacePath("projects") &&
      latest.current.search === nav.search
    )
      open(project.id)
  }
  async function copy(project: ProjectInfo) {
    try {
      await navigator.clipboard.writeText(project.path)
      setNotice(tr("Chemin de « {0} » copié.", project.name))
    } catch {
      setNotice(tr("Chemin à copier : {0}", project.path))
    }
  }
  function backToProjects() {
    void load()
    nav.backOr(
      workspacePath("projects") +
        patchSearch(nav.search, { [PARAM_PROJECT]: null, [PARAM_FILE]: null }),
    )
  }
  if (editor)
    return (
      <div style={{ height: "100%", minHeight: 0, position: "relative" }}>
        <ProjectDesktop key={editor.id} name={editor.name} onBack={backToProjects}>
          <Ide
            project={editor}
            subscribe={subscribe}
            threadBar={threadBar}
            onThreadDock={onThreadDock}
            onBack={backToProjects}
          />
        </ProjectDesktop>
      </div>
    )
  return (
    <div className="ob-scroll project-shelf">
      {visible && projects && !loading && !failed && <SelectedDestination page="projects" />}
      <div className="project-inner">
        <header>
          <h1>{tr("Projets")}</h1>
          {canCreateShared && (
            <button
              type="button"
              data-ob-ui-protected="true"
              onClick={() => pushSearch(
                { [PARAM_PROJECT]: null, [PARAM_FILE]: null },
                { pathname: configPath("team-projects") },
              )}
            >
              {tr("Gérer les projets d’équipe")}
            </button>
          )}
          <button type="button" onClick={() => setAction({ kind: "link" })}>
            {tr("Lier un dossier")}
          </button>
          <button
            type="button"
            className="project-primary"
            data-ob-tour="projects.add"
            onClick={() => setAction({ kind: "create" })}
          >
            <AddIcon />{tr(" Nouveau projet")}
          </button>
        </header>
        <p>
          {tr("Ouvrez un dossier dans l’éditeur ou tapez ")}<code>@projects/</code>{tr(" dans une conversation pour le joindre au contexte.")}
        </p>
        {notice && (
          <Alert severity="info" onClose={() => setNotice("")}>
            {notice}
          </Alert>
        )}
        {failed && (
          <Alert
            severity="error"
            action={
              <Button disabled={loading} onClick={load}>
                {tr("Réessayer")}
              </Button>
            }
          >
            {tr("Impossible de charger les projets.")}{" "}
            {projects ? tr("Dernière liste connue.") : ""}
          </Alert>
        )}
        {id && projects && !failed && !loading && (
          <Alert
            severity="warning"
            onClose={() =>
              pushSearch(
                { [PARAM_PROJECT]: null, [PARAM_FILE]: null },
                { replace: true },
              )
            }
          >
            {tr("Ce projet ne figure plus dans la liste.")}
          </Alert>
        )}
        {!projects && !failed && (
          <>
            <output className="ob-sr-status">{tr("Chargement des projets")}</output>
            {[1, 2, 3].map((i) => (
              <div className="ob-skeleton project-placeholder" key={i} />
            ))}
          </>
        )}
        {projects?.length === 0 && (
          <div className="project-empty">
            <FolderIcon width={40} height={40} />
            <h2>{tr("Aucun projet")}</h2>{tr("Créez un espace de travail ou liez un dossier existant du bureau Open-bot.")}
          </div>
        )}
        {!!projects?.length && (
          <>
            <div className="project-tools">
              <input
                type="search"
                autoComplete="off"
                aria-label={tr("Rechercher un projet")}
                data-ob-tour="projects.search"
                placeholder={tr("Nom ou chemin du dossier…")}
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation()
                    setQuery("")
                  }
                }}
              />
              <select
                aria-label={tr("Trier les projets")}
                value={sort}
                onChange={(e) => setSort(e.currentTarget.value)}
              >
                <option value="recent">{tr("Plus récents")}</option>
                <option value="old">{tr("Plus anciens")}</option>
                <option value="name">{tr("Nom A–Z")}</option>
              </select>
              <button
                type="button"
                disabled={loading}
                aria-label={tr("Actualiser les projets")}
                onClick={load}
              >
                <RefreshIcon />
              </button>
            </div>
            <div className="project-tools">
              {(["all", "shared", "general", "plugins"] as const)
                .filter((key) => key !== "shared" || groups.shared.length > 0)
                .map((key) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={category === key}
                    onClick={() => setCategory(key)}
                  >
                    {categories[key]} ·{" "}
                    {key === "all" ? count : groups[key].length}
                  </button>
                ))}
            </div>
            {!(category === "all" ? count : groups[category].length) && (
              <div className="project-empty">
                {tr("Aucun résultat.")}{" "}
                <button
                  type="button"
                  onClick={() => {
                    setQuery("")
                    setCategory("all")
                  }}
                >
                  {tr("Effacer les filtres")}
                </button>
              </div>
            )}
            {(["shared", "general", "plugins"] as const).map(
              (key) =>
                (category === "all" || category === key) &&
                groups[key].length > 0 && (
                  <section key={key}>
                    <h2>
                      {categories[key]} <small>{groups[key].length}</small>
                    </h2>
                    {groups[key].map((p) => (
                      <article key={p.id}>
                        <button
                          type="button"
                          className="project-open"
                          aria-label={tr("Ouvrir {0}", p.name)}
                          onClick={() => open(p.id)}
                        >
                          <span aria-hidden="true">
                            {p.name.slice(0, 2).toUpperCase()}
                          </span>
                          <span>
                            <strong>{p.name}</strong>
                            <code>{p.path}</code>
                          </span>
                        </button>
                        <small>
                          {p.shared
                            ? [
                                p.archived
                                  ? tr("Archivé · lecture seule")
                                  : p.readOnly
                                    ? tr("Lecture seule")
                                    : p.role === "admin"
                                      ? tr("Admin")
                                      : tr("Éditeur"),
                                p.mountPending
                                  ? tr("Montage en attente (tour actif)")
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")
                            : tr("Créé le {0}", date.format(p.createdAt))}
                        </small>
                        <div className="project-actions">
                          <button
                            type="button"
                            title={tr("Copier le chemin")}
                            aria-label={tr("Copier le chemin de {0}", p.name)}
                            onClick={() => void copy(p)}
                          >
                            <ContentCopyIcon />
                          </button>
                          {!p.shared && (
                            <>
                              <button
                                type="button"
                                title={tr("Renommer")}
                                aria-label={tr("Renommer {0}", p.name)}
                                onClick={() =>
                                  setAction({ kind: "rename", project: p })
                                }
                              >
                                <EditIcon />
                              </button>
                              <button
                                type="button"
                                aria-label={tr("Retirer {0} de la liste", p.name)}
                                onClick={() =>
                                  setAction({ kind: "remove", project: p })
                                }
                              >
                                {tr("Retirer")}
                              </button>
                            </>
                          )}
                        </div>
                      </article>
                    ))}
                  </section>
                ),
            )}
          </>
        )}
      </div>
      {action && visible && (
        <ProjectDialog
          action={action}
          projects={projects ?? []}
          canCreateShared={canCreateShared}
          close={() => setAction(null)}
          commit={commit}
        />
      )}
    </div>
  )
}
