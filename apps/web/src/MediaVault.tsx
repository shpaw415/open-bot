import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import { useEffect, useId, useMemo, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api, ApiHttpError } from "./api"
import { patchSearch, searchParam, usePaneNav } from "./back-nav"
import type { EventStream } from "./hooks"
import {
  ArrowBackIcon,
  ChevronRightIcon,
  DeleteIcon,
  DescriptionIcon,
  DownloadIcon,
  FolderIcon,
  ImageIcon,
  Model3dIcon,
  VideoIcon,
} from "./icons"
import { MediaFileActions } from "./plugin-resources"
import { SelectedDestination } from "./dashboard-arrival"
import { Model3dView } from "./Model3dView"
import { PARAM_ALBUM, PARAM_ITEM } from "./routes"
import { normalizeSearchText } from "./search"
import "./media-vault.css"

const kinds = {
  image: { label: "Images", icon: ImageIcon },
  video: { label: "Vidéos", icon: VideoIcon },
  model3d: { label: "3D", icon: Model3dIcon },
  file: { label: "Fichiers", icon: DescriptionIcon },
}
type Kind = keyof typeof kinds
type Cover = { id: string; name: string; kind: Kind; url: string }
type Item = Cover & {
  albumId: string
  title: string
  createdAt: number
  bytes: number
  mime: string
  sourcePath: string
}
type Album = {
  id: string
  name: string
  createdAt: number
  sessionId: string | null
  latest: Cover | null
  count: number
}
type Library = { albums: Album[] } | { album: Album; items: Item[] }
type Target = Album | Item
function accessLost(error: unknown) {
  return (
    error instanceof ApiHttpError && [401, 403, 404, 410].includes(error.status)
  )
}

function size(bytes: number, tr: ReturnType<typeof useDashboardText>["tr"]) {
  const scale = bytes >= 1048576 ? 2 : bytes >= 1024 ? 1 : 0
  return `${(bytes / 1024 ** scale).toLocaleString(tr.locale, { maximumFractionDigits: 1 })} ${(tr.fr ? ["o", "Kio", "Mio"] : ["B", "KiB", "MiB"])[scale]}`
}
function title(row: Target) {
  return ("title" in row && row.title) || row.name
}
function CoverImage({ cover }: { cover: Cover | null }) {
  const [failed, setFailed] = useState(false)
  const Icon = cover ? kinds[cover.kind].icon : FolderIcon
  return (
    <span className="mv-cover" aria-hidden="true">
      {cover?.kind === "image" && !failed ? (
        <img
          loading="lazy"
          decoding="async"
          src={cover.url}
          alt=""
          onError={() => setFailed(true)}
        />
      ) : (
        <Icon width={36} height={36} />
      )}
    </span>
  )
}

function Preview({ item }: { item: Item }) {
  const { tr } = useDashboardText()
  const [failed, setFailed] = useState(false)
  if (failed)
    return (
      <div>
        <p>{tr("Aperçu indisponible.")}</p>
        <button type="button" onClick={() => setFailed(false)}>
          {tr("Réessayer")}
        </button>
      </div>
    )
  if (item.kind === "image")
    return (
      <img src={item.url} alt={title(item)} onError={() => setFailed(true)} />
    )
  if (item.kind === "video")
    return (
      // biome-ignore lint/a11y/useMediaCaption: user media has no caption track
      <video
        controls
        src={item.url}
        aria-label={title(item)}
        onError={() => setFailed(true)}
      />
    )
  if (item.kind === "model3d")
    return <Model3dView src={item.url} alt={title(item)} />
  return (
    <div>
      <DescriptionIcon width={48} height={48} />
      <p>{item.name}</p>
      <a href={item.url} download={item.name}>
        {tr("Télécharger le fichier")}
      </a>
    </div>
  )
}

export function MediaVault({
  subscribe,
  onOpenChat,
  visible = true,
}: {
  subscribe?: EventStream["subscribe"]
  onOpenChat?: () => void
  visible?: boolean
}) {
  const { tr } = useDashboardText()
  const kindName = (key: Kind) => tr.fr ? kinds[key].label : ({ image: "Images", video: "Videos", model3d: "3D", file: "Files" })[key]
  const nav = usePaneNav()
  const albumId = searchParam(nav.search, PARAM_ALBUM)
  const itemId = searchParam(nav.search, PARAM_ITEM)
  const [refresh, setRefresh] = useState(0)
  const [snapshot, setSnapshot] = useState<{
    key: string
    data?: Library
    failed: boolean
  }>()
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState<Target | null>(null)
  const [original, setOriginal] = useState(false)
  const [failure, setFailure] = useState("")
  const dialogId = useId()
  const [albumsQuery, setAlbumsQuery] = useState("")
  const [filesQuery, setFilesQuery] = useState("")
  const [kind, setKind] = useState<Kind | "all">("all")
  const [sort, setSort] = useState("recent")
  const [list, setList] = useState(false)
  const query = albumId ? filesQuery : albumsQuery
  const setQuery = albumId ? setFilesQuery : setAlbumsQuery
  const data = snapshot?.key === albumId ? snapshot.data : undefined
  const failed = snapshot?.key === albumId && snapshot.failed
  const album = data && "album" in data ? data.album : null
  const rows = data && ("items" in data ? data.items : data.albums)
  const current =
    data && "items" in data
      ? data.items.find((i) => i.id === itemId)
      : undefined
  const { pushSearch } = nav
  const latest = useRef(nav)
  latest.current = nav
  const root = useRef<HTMLDivElement>(null)
  const previous = useRef({ albumId, itemId: "" })
  const reading = useRef<{ stop: AbortController; dirty: boolean } | null>(null)
  const deleting = useRef<Target | null>(null)

  // A vanished album or expired login must retire both the viewer and
  // pending confirmations. The server may finish a DELETE after we leave.
  function retire() {
    reading.current?.stop.abort()
    reading.current = null
    deleting.current = null
    setBusy(false)
    setTarget(null)
    setNotice("")
    setSnapshot({ key: albumId, failed: true })
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh invalidates the current URL on retry and media events
  useEffect(() => {
    if (!visible) {
      setSnapshot(undefined)
      return
    }
    const stop = new AbortController()
    const read = { stop, dirty: false }
    reading.current = read
    const path = albumId
      ? `/api/media/albums/${encodeURIComponent(albumId)}/items`
      : "/api/media/albums"
    setSnapshot((old) =>
      old?.key === albumId ? { ...old, failed: false } : undefined,
    )
    api<Library>(path, { signal: stop.signal, cache: "no-store" })
      .then((result) => {
        if (stop.signal.aborted) return
        if (
          albumId
            ? !(
                "items" in result &&
                result.album?.id === albumId &&
                Array.isArray(result.items)
              )
            : !("albums" in result && Array.isArray(result.albums))
        )
          throw new Error("Invalid media response")
        setSnapshot({ key: albumId, data: result, failed: false })
      })
      .catch((error) => {
        if (stop.signal.aborted) return
        if (accessLost(error)) return retire()
        setSnapshot((old) => ({
          key: albumId,
          data: old?.key === albumId ? old.data : undefined,
          failed: true,
        }))
      })
      .finally(() => {
        if (stop.signal.aborted) return
        reading.current = null
        if (read.dirty) setRefresh((n) => n + 1)
      })
    return () => {
      reading.current = null
      stop.abort()
    }
  }, [visible, albumId, refresh])
  useEffect(() => {
    if (!visible) return
    // An album import emits one change per file. Batch each short burst
    // without postponing the refresh indefinitely during a large import.
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = subscribe?.((event) => {
      if (event.type !== "media.changed" && event.type !== "session.idle")
        return
      if (timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        // Do not keep aborting a slow read while more files arrive.
        if (reading.current) reading.current.dirty = true
        else setRefresh((n) => n + 1)
      }, 100)
    })
    return () => {
      clearTimeout(timer)
      unsubscribe?.()
    }
  }, [visible, subscribe])

  // biome-ignore lint/correctness/useExhaustiveDependencies: deletion feedback belongs to this visible album only
  useEffect(() => {
    setNotice("")
    setBusy(false)
    return () => {
      deleting.current = null
    }
  }, [visible, albumId])

  useEffect(() => {
    if (!visible || !itemId || busy || failed || target) return
    if (!albumId || (data && !current))
      pushSearch({ [PARAM_ITEM]: null }, { replace: true })
  }, [
    visible,
    itemId,
    albumId,
    current,
    data,
    busy,
    failed,
    target,
    pushSearch,
  ])
  useEffect(() => {
    if (!visible) {
      setTarget(null)
      return
    }
    if (previous.current.albumId !== albumId) {
      setFilesQuery("")
      setKind("all")
    }
    const displayed = current?.id ?? ""
    if (
      previous.current.itemId !== displayed ||
      previous.current.albumId !== albumId
    ) {
      setTarget(null)
      if (nav.active)
        root.current
          ?.querySelector<HTMLElement>("[data-mv-focus]")
          ?.focus({ preventScroll: true })
    }
    previous.current = { albumId, itemId: displayed }
  }, [visible, albumId, current?.id, nav.active])

  const dates = useMemo(() => new Intl.DateTimeFormat(tr.locale, { dateStyle: "medium" }), [tr.locale])
  const names = useMemo(() => new Intl.Collator(tr.locale, { numeric: true, sensitivity: "base" }), [tr.locale])
  const matches = useMemo(() => {
    const search = normalizeSearchText(query.trim())
    const words = search.split(/\s+/)
    const filtered = search
      ? (rows ?? []).filter((row) => {
          const text = normalizeSearchText(
            "kind" in row ? `${row.name} ${row.title} ${row.mime}` : row.name,
          )
          return words.every((w) => text.includes(w))
        })
      : [...(rows ?? [])]
    return filtered.sort((a, b) =>
      sort === "name"
        ? names.compare(title(a), title(b))
        : (a.createdAt - b.createdAt) * (sort === "recent" ? -1 : 1),
    )
  }, [rows, query, sort, names])
  const totals = useMemo(() => {
    const counts = {
      all: matches.length,
      image: 0,
      video: 0,
      model3d: 0,
      file: 0,
    }
    for (const row of matches) if ("kind" in row) counts[row.kind]++
    return counts
  }, [matches])
  const shown = useMemo(
    () =>
      kind === "all"
        ? matches
        : matches.filter((row) => !("kind" in row) || row.kind === kind),
    [matches, kind],
  )
  const sequence =
    current && !shown.some((row) => row.id === itemId) ? [current] : shown
  const index = sequence.findIndex((row) => row.id === itemId)
  function page(delta: number) {
    const next = sequence[index + delta]
    if (next) pushSearch({ [PARAM_ITEM]: next.id }, { replace: true })
  }
  function back() {
    nav.backOr(
      nav.pathname +
        patchSearch(
          nav.search,
          current
            ? { [PARAM_ITEM]: null }
            : { [PARAM_ALBUM]: null, [PARAM_ITEM]: null },
        ),
    )
  }
  function ask(row: Target) {
    setFailure("")
    setOriginal(false)
    setTarget(row)
  }
  async function remove() {
    if (!target || busy) return
    deleting.current = target
    setBusy(true)
    setFailure("")
    const file = "kind" in target
    const next = sequence[index + 1] ?? sequence[index - 1]
    try {
      const result = await api<{ warnings: string[]; sourceDeleted: number }>(
        `/api/media/${file ? "items" : "albums"}/${encodeURIComponent(target.id)}${original ? "?source=1" : ""}`,
        { method: "DELETE" },
      )
      if (deleting.current !== target) return
      setNotice(
        [
          tr("{0} : suppression du coffre effectuée.", target.name),
          original
            ? tr("Fichiers supprimés du bureau : {0}.", result.sourceDeleted)
            : "",
          ...(result.warnings ?? []),
        ].join(" "),
      )
      setTarget(null)
      setSnapshot((old) => {
        if (!old?.data || old.key !== albumId) return old
        const d = old.data
        return {
          ...old,
          data:
            "items" in d
              ? { ...d, items: d.items.filter((i) => i.id !== target.id) }
              : { albums: d.albums.filter((a) => a.id !== target.id) },
        }
      })
      if (
        file &&
        latest.current.search === nav.search &&
        latest.current.pathname === nav.pathname
      )
        pushSearch({ [PARAM_ITEM]: next?.id ?? null }, { replace: true })
      setRefresh((n) => n + 1)
    } catch (error) {
      if (deleting.current !== target) return
      if (accessLost(error)) return retire()
      setFailure(
        tr("Suppression non confirmée. Fermez cette fenêtre et actualisez la liste pour vérifier."),
      )
    } finally {
      if (deleting.current === target) {
        deleting.current = null
        setBusy(false)
      }
    }
  }
  if (!visible) return null
  const stale =
    target &&
    (!rows?.some(
      (row) =>
        row.id === target.id &&
        ("kind" in target ||
          ("count" in row &&
            row.count === target.count &&
            row.latest?.id === target.latest?.id)),
    ) ||
      failed)
  const label = albumId ? tr("Rechercher dans cet album") : tr("Rechercher un album")
  return (
    <div className="mv-root" ref={root}>
      {data && !failed && (
        <SelectedDestination page="media" id={album?.id} child={current?.id} />
      )}
      {failed && (
        <Alert
          severity="error"
          action={
            <Button onClick={() => setRefresh((n) => n + 1)}>{tr("Réessayer")}</Button>
          }
        >
          {tr("Chargement impossible. ")}{data ? tr("Dernières données connues.") : ""}
        </Alert>
      )}
      {notice && (
        <Alert severity="info" onClose={() => setNotice("")}>
          {notice}
        </Alert>
      )}
      <div className="ob-scroll mv-scroll" hidden={!!current} key={albumId}>
        <div className="mv-library">
          <div className="mv-bar" data-ob-tour="media.albums">
            {albumId && (
              <button type="button" onClick={back}>
                <ArrowBackIcon /> Albums
              </button>
            )}
            <h1 tabIndex={-1} data-mv-focus={!current || undefined}>
              {albumId ? (album?.name ?? "Album") : tr("Médias")}
            </h1>
            <button type="button" onClick={() => setRefresh((n) => n + 1)}>
              {tr("Actualiser")}
            </button>
          </div>
          {rows && (
            <p>
              {album
                ? tr("{0} élément(s) · {1}", rows.length, size(rows.reduce((sum, row) => sum + ("bytes" in row ? row.bytes : 0), 0), tr))
                : tr("{0} album(s) · Les copies restent disponibles après la suppression d’une conversation.", rows.length)}
            </p>
          )}
          {!rows && !failed && (
            <div className="mv-grid">
              <output className="ob-sr-status">{tr("Chargement des médias")}</output>
              {[1, 2, 3, 4].map((n) => (
                <div key={n} className="ob-skeleton mv-cover" />
              ))}
            </div>
          )}
          {rows && rows.length === 0 && (
            <div className="mv-empty">
              <FolderIcon />
              <p>
                {albumId
                  ? tr("Cet album est vide.")
                  : tr("Les images, vidéos et modèles 3D de vos conversations apparaîtront ici.")}
              </p>
              {onOpenChat && (
                <button type="button" onClick={onOpenChat}>
                  {tr("Ouvrir les conversations")}
                </button>
              )}
            </div>
          )}
          {!!rows?.length && (
            <>
              <div className="mv-bar">
                <input
                  type="search"
                  autoComplete="off"
                  value={query}
                  aria-label={label}
                  placeholder={label}
                  onChange={(e) => setQuery(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.stopPropagation()
                      setQuery("")
                    }
                  }}
                />
                <select
                  aria-label={tr("Trier par")}
                  value={sort}
                  onChange={(e) => setSort(e.currentTarget.value)}
                >
                  <option value="recent">{tr("Plus récents")}</option>
                  <option value="old">{tr("Plus anciens")}</option>
                  <option value="name">{tr("Nom A–Z")}</option>
                </select>
                <button
                  type="button"
                  aria-pressed={list}
                  onClick={() => setList(!list)}
                >
                  {list ? tr("Grille") : tr("Liste")}
                </button>
              </div>
              <div className="mv-bar">
                {album &&
                  (Object.keys(totals) as (Kind | "all")[]).map((k) => (
                    <button
                      type="button"
                      key={k}
                      aria-pressed={kind === k}
                      onClick={() => setKind(k)}
                    >
                      {k === "all" ? tr("Tout") : kindName(k)} · {totals[k]}
                    </button>
                  ))}
                <output>
                  {shown.length} / {rows.length}
                </output>
              </div>
              {!shown.length && (
                <div className="mv-empty">
                  {tr("Aucun résultat.")}{" "}
                  <button
                    type="button"
                    onClick={() => {
                      setKind("all")
                      setQuery("")
                    }}
                  >
                    {tr("Effacer les filtres")}
                  </button>
                </div>
              )}
              <div className={list ? "mv-list" : "mv-grid"}>
                {shown.map((row) => {
                  const file = "kind" in row
                  const cover = file ? row : row.latest
                  return (
                    <article key={row.id}>
                      <button
                        className="mv-open"
                        type="button"
                        onClick={() =>
                          pushSearch(
                            file
                              ? { [PARAM_ITEM]: row.id }
                              : { [PARAM_ALBUM]: row.id, [PARAM_ITEM]: null },
                          )
                        }
                      >
                        <CoverImage key={cover?.url} cover={cover} />
                        <span className="mv-caption">
                          <strong title={title(row)}>{title(row)}</strong>
                          <small>
                            {file
                              ? `${kindName(row.kind)} · ${size(row.bytes, tr)}`
                              : tr("{0} élément(s){1}", row.count, row.sessionId ? " · Conversation" : "")}
                          </small>
                          <small>{dates.format(row.createdAt)}</small>
                        </span>
                      </button>
                      {file ? (
                        <a
                          href={row.url}
                          download={row.name}
                          aria-label={tr("Télécharger {0}", row.name)}
                        >
                          <DownloadIcon />
                        </a>
                      ) : (
                        <button
                          type="button"
                          disabled={busy || !!failed}
                          aria-label={tr("Supprimer l’album {0}", row.name)}
                          onClick={() => ask(row)}
                        >
                          <DeleteIcon />
                        </button>
                      )}
                    </article>
                  )
                })}
              </div>
            </>
          )}
        </div>
      </div>
      {current && (
        <section
          className="mv-view"
          aria-label={tr("Visionneuse")}
          onKeyDown={(e) => {
            if (
              !nav.active ||
              target ||
              busy ||
              e.defaultPrevented ||
              e.altKey ||
              e.ctrlKey ||
              e.metaKey ||
              (e.target as Element).closest("video,canvas,input")
            )
              return
            if (e.key === "Escape") back()
            else if (e.key === "ArrowRight") page(1)
            else if (e.key === "ArrowLeft") page(-1)
            else return
            e.preventDefault()
            e.stopPropagation()
          }}
        >
          <div className="mv-bar">
            <button
              type="button"
              data-mv-focus
              aria-label={tr("Fermer la visionneuse")}
              onClick={back}
            >
              <ArrowBackIcon />
            </button>
            <strong>{title(current)}</strong>
            {!failed && <MediaFileActions item={current} />}
            <a
              href={current.url}
              download={current.name}
              aria-label={tr("Télécharger {0}", current.name)}
            >
              <DownloadIcon />
            </a>
            <button
              type="button"
              disabled={busy || !!failed}
              aria-label={tr("Supprimer {0}", current.name)}
              onClick={() => ask(current)}
            >
              <DeleteIcon />
            </button>
          </div>
          <div className="mv-stage">
            <Preview key={current.id} item={current} />
          </div>
          <div className="mv-bar">
            <button
              type="button"
              aria-label={tr("Précédent")}
              disabled={index <= 0}
              onClick={() => page(-1)}
            >
              <ArrowBackIcon />
            </button>
            <output>
              {index + 1} / {sequence.length} · {size(current.bytes, tr)} ·{" "}
              {dates.format(current.createdAt)}
            </output>
            <button
              type="button"
              aria-label={tr("Suivant")}
              disabled={index >= sequence.length - 1}
              onClick={() => page(1)}
            >
              <ChevronRightIcon />
            </button>
          </div>
        </section>
      )}
      <AccessibleDialog
        open={!!target}
        suspendEscape={busy}
        onClose={() => !busy && setTarget(null)}
        aria-labelledby={dialogId}
      >
        <DialogTitle id={dialogId}>
          {target && "count" in target
            ? tr("Supprimer l’album")
            : tr("Supprimer le fichier")}
        </DialogTitle>
        {target && (
          <DialogContent>
            <div style={{ overflowWrap: "anywhere" }}>
              <strong>{target.name}</strong>
              <p>
                {"count" in target
                  ? tr("L’album entier et ses {0} copie(s) seront supprimés du coffre.", target.count)
                  : tr("La copie sera supprimée du coffre.")}{" "}
                {tr("Cette action est définitive.")}
              </p>
              {("count" in target ? target.count > 0 : !!target.sourcePath) && (
                <label>
                  <input
                    type="checkbox"
                    checked={original}
                    disabled={busy || !!stale}
                    onChange={(e) => setOriginal(e.currentTarget.checked)}
                  />{" "}
                  {tr("Supprimer aussi")}{" "}
                  {"count" in target
                    ? tr("les fichiers originaux")
                    : tr("le fichier original")}{" "}
                  {tr("du bureau")}
                </label>
              )}
              {"sourcePath" in target && <p>{target.sourcePath}</p>}
              {original ? (
                <Alert severity="warning">
                  {tr("Le bureau doit être actif. Les fichiers à ces emplacements peuvent avoir changé depuis leur enregistrement.")}
                </Alert>
              ) : (
                <p>{tr("Les originaux restent sur le bureau.")}</p>
              )}
              {stale && (
                <Alert severity="warning">
                  {tr("La sélection a changé. Fermez et vérifiez la liste.")}
                </Alert>
              )}
              {failure && <Alert severity="error">{failure}</Alert>}
            </div>
          </DialogContent>
        )}
        <DialogActions>
          <Button disabled={busy} onClick={() => setTarget(null)}>
            {tr("Annuler")}
          </Button>
          <Button
            color="error"
            disabled={busy || !!stale || !!failure}
            onClick={() => void remove()}
          >
            {busy
              ? tr("Suppression…")
              : original
                ? tr("Supprimer aussi du bureau")
                : tr("Supprimer du coffre")}
          </Button>
        </DialogActions>
      </AccessibleDialog>
    </div>
  )
}
