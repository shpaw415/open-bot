import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import CheckBox from "@shpaw415/mui-lite/CheckBox"
import FormControlLabel from "@shpaw415/mui-lite/FormControlLabel"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import { patchSearch, searchParam, usePaneNav } from "./back-nav"
import { Chip } from "./chip"
import type { EventStream } from "./hooks"
import {
  ArrowBackIcon,
  ChatIcon,
  ChevronRightIcon,
  DeleteIcon,
  DescriptionIcon,
  DownloadIcon,
  FolderIcon,
  ImageIcon,
  Model3dIcon,
  VideoIcon,
} from "./icons"
import { Model3dView } from "./Model3dView"
import { PARAM_ALBUM, PARAM_ITEM } from "./routes"
import Stack from "./stack"

type Kind = "image" | "video" | "model3d" | "file"
type Filter = "all" | Kind

type Latest = { id: string; kind: Kind; name: string; url: string }

type Album = {
  id: string
  name: string
  sessionId: string | null
  createdAt: number
  count: number
  latest: Latest | null
}

type Item = {
  id: string
  albumId: string
  kind: Kind
  name: string
  title: string
  mime: string
  bytes: number
  sourcePath: string
  createdAt: number
  url: string
}

const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "Tout" },
  { key: "image", label: "Images" },
  { key: "model3d", label: "3D" },
  { key: "video", label: "Vidéos" },
  { key: "file", label: "Autres" },
]

function kindIcon(kind: Kind) {
  if (kind === "image") return <ImageIcon />
  if (kind === "video") return <VideoIcon />
  if (kind === "model3d") return <Model3dIcon />
  return <DescriptionIcon />
}

function formatBytes(value: number) {
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(value / 1024))} KB`
}

export function MediaVault({
  subscribe,
  onOpenChat,
}: {
  subscribe?: EventStream["subscribe"]
  /** Shell navigation to Conversations (the empty-state CTA). */
  onOpenChat?: () => void
}) {
  const [albums, setAlbums] = useState<Album[] | null>(null)
  // Album and viewer are URL screens (?album=, ?item=): albums → album →
  // viewer is the app stack, so Back walks it exactly like the on-screen
  // back arrows, and a reload/deep link restores the open item.
  const paneNav = usePaneNav()
  const { pushSearch, backOr } = paneNav
  const paneNavRef = useRef(paneNav)
  paneNavRef.current = paneNav
  const locationSearch = paneNav.search
  const albumParam = searchParam(locationSearch, PARAM_ALBUM)
  const itemParam = searchParam(locationSearch, PARAM_ITEM)
  const [albumId, setAlbumId] = useState(() =>
    searchParam(locationSearch, PARAM_ALBUM),
  )
  const [items, setItems] = useState<Item[]>([])
  const itemsAlbumRef = useRef("")
  const [filter, setFilter] = useState<Filter>("all")
  const [viewerId, setViewerId] = useState(() =>
    searchParam(locationSearch, PARAM_ITEM),
  )
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [dropAlbum, setDropAlbum] = useState<Album | null>(null)
  const albumTitleId = useId()
  const itemTitleId = useId()
  const [dropItem, setDropItem] = useState<Item | null>(null)
  // Deleting only the vault copy is the default; touching the desktop
  // original is always an explicit choice, reset for every dialog.
  const [dropSource, setDropSource] = useState(false)

  function askDeleteAlbum(row: Album) {
    setDropSource(false)
    setDropAlbum(row)
  }

  function askDeleteItem(row: Item) {
    setDropSource(false)
    setDropItem(row)
  }

  const loadAlbums = useCallback(() => {
    api<{ albums: Album[] }>("/api/media/albums")
      .then((body) => setAlbums(body.albums ?? []))
      .catch((caught) =>
        setError(caught instanceof Error ? caught.message : "load failed"),
      )
  }, [])

  const loadItems = useCallback(
    (id: string) => {
      if (!id) return
      api<{ items: Item[] }>(
        `/api/media/albums/${encodeURIComponent(id)}/items`,
      )
        .then((body) => {
          itemsAlbumRef.current = id
          setItems(body.items ?? [])
        })
        .catch((caught) => {
          setAlbumId("")
          setViewerId("")
          setItems([])
          pushSearch(
            { [PARAM_ALBUM]: null, [PARAM_ITEM]: null },
            { replace: true },
          )
          setError(caught instanceof Error ? caught.message : "load failed")
        })
    },
    [pushSearch],
  )

  useEffect(() => {
    loadAlbums()
  }, [loadAlbums])

  useEffect(() => {
    if (!albumId) return
    loadItems(albumId)
  }, [albumId, loadItems])

  useEffect(() => {
    if (!subscribe) return
    return subscribe((event) => {
      if (event.type !== "media.changed" && event.type !== "session.idle")
        return
      loadAlbums()
      if (albumId) loadItems(albumId)
    })
  }, [subscribe, loadAlbums, loadItems, albumId])

  const shown = useMemo(
    () =>
      filter === "all" ? items : items.filter((item) => item.kind === filter),
    [items, filter],
  )
  const viewerIndex = shown.findIndex((item) => item.id === viewerId)
  const current = viewerIndex >= 0 ? shown[viewerIndex] : null
  const album = albums?.find((row) => row.id === albumId) ?? null

  // Traversals move ?album=/?item=; the view follows. Local opens below
  // set state + URL together, so the applied refs make this a no-op for
  // everything except Back/Forward and shell navigation.
  const appliedAlbumRef = useRef(albumParam)
  const appliedItemRef = useRef(itemParam)
  useEffect(() => {
    if (appliedAlbumRef.current !== albumParam) {
      appliedAlbumRef.current = albumParam
      if (albumParam !== albumId) {
        setFilter("all")
        setAlbumId(albumParam)
      }
    }
    if (appliedItemRef.current !== itemParam) {
      appliedItemRef.current = itemParam
      if (itemParam !== viewerId) setViewerId(itemParam)
    }
  }, [albumParam, itemParam, albumId, viewerId])

  // A ?item= naming a deleted/unknown item (stale entry, just-deleted
  // neighbor math) resolves to the album grid, never a blank viewer.
  useEffect(() => {
    if (!viewerId || !albumId) return
    if (itemsAlbumRef.current !== albumId) return
    if (items.some((item) => item.id === viewerId)) return
    setViewerId("")
    pushSearch({ [PARAM_ITEM]: null }, { replace: true })
  }, [viewerId, albumId, items, pushSearch])

  const openViewer = useCallback(
    (id: string) => {
      appliedItemRef.current = id
      setViewerId(id)
      pushSearch({ [PARAM_ITEM]: id })
    },
    [pushSearch],
  )

  // Paging inside the viewer replaces: Back exits to the grid, it does
  // not walk every photo the user swiped through.
  const pageViewer = useCallback(
    (id: string) => {
      appliedItemRef.current = id
      setViewerId(id)
      pushSearch({ [PARAM_ITEM]: id }, { replace: true })
    },
    [pushSearch],
  )

  const closeViewer = useCallback(() => {
    appliedItemRef.current = ""
    setViewerId("")
    backOr(
      paneNavRef.current.pathname +
        patchSearch(paneNavRef.current.search, { [PARAM_ITEM]: null }),
    )
  }, [backOr])

  const closeAlbum = useCallback(() => {
    appliedAlbumRef.current = ""
    appliedItemRef.current = ""
    setViewerId("")
    setAlbumId("")
    backOr(
      paneNavRef.current.pathname +
        patchSearch(paneNavRef.current.search, {
          [PARAM_ALBUM]: null,
          [PARAM_ITEM]: null,
        }),
    )
  }, [backOr])

  useEffect(() => {
    if (!current) return
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        closeViewer()
        return
      }
      if (event.key === "ArrowRight") {
        const next = shown[viewerIndex + 1]
        if (next) pageViewer(next.id)
      }
      if (event.key === "ArrowLeft") {
        const prev = shown[viewerIndex - 1]
        if (prev) pageViewer(prev.id)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [current, shown, viewerIndex, closeViewer, pageViewer])

  function openAlbum(id: string) {
    setFilter("all")
    appliedItemRef.current = ""
    appliedAlbumRef.current = id
    setViewerId("")
    setAlbumId(id)
    pushSearch({ [PARAM_ALBUM]: id, [PARAM_ITEM]: null })
  }

  async function removeAlbum() {
    if (!dropAlbum) return
    setBusy(true)
    setError("")
    try {
      const flag = dropSource ? "?source=1" : ""
      const body = await api<{
        ok: boolean
        sourceDeleted: number
        warnings: string[]
      }>(`/api/media/albums/${encodeURIComponent(dropAlbum.id)}${flag}`, {
        method: "DELETE",
      })
      if (body.warnings?.length) setError(body.warnings.join(" "))
      if (albumId === dropAlbum.id) {
        appliedAlbumRef.current = ""
        appliedItemRef.current = ""
        setAlbumId("")
        setItems([])
        setViewerId("")
        pushSearch(
          { [PARAM_ALBUM]: null, [PARAM_ITEM]: null },
          { replace: true },
        )
      }
      setDropAlbum(null)
      loadAlbums()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "delete failed")
    } finally {
      setBusy(false)
    }
  }

  async function removeItem() {
    if (!dropItem) return
    setBusy(true)
    setError("")
    try {
      const flag = dropSource ? "?source=1" : ""
      const body = await api<{
        ok: boolean
        sourceDeleted: number
        warnings: string[]
      }>(`/api/media/items/${encodeURIComponent(dropItem.id)}${flag}`, {
        method: "DELETE",
      })
      if (body.warnings?.length) setError(body.warnings.join(" "))
      if (viewerId === dropItem.id) {
        const next = shown[viewerIndex + 1] ?? shown[viewerIndex - 1]
        const nextId = next && next.id !== dropItem.id ? next.id : ""
        appliedItemRef.current = nextId
        setViewerId(nextId)
        pushSearch({ [PARAM_ITEM]: nextId || null }, { replace: true })
      }
      setDropItem(null)
      loadAlbums()
      if (albumId) loadItems(albumId)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "delete failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Box
      sx={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
    >
      <Box className="ob-scroll" sx={{ flex: 1, minHeight: 0, p: 2 }}>
        {error ? (
          <Alert severity="error" sx={{ mb: 1 }} onClose={() => setError("")}>
            {error}
          </Alert>
        ) : null}
        {!albumId ? (
          <>
            {/* The Media workspace tab has no other title (the top bar only
                carries thread context) — this is the page heading. */}
            <Typography variant="h6" component="h1">
              Coffre à médias
            </Typography>
            <Typography variant="caption" color="textSecondary">
              Copies enregistrées de vos images, vidéos et modèles 3D. Les
              médias des conversations arrivent ici automatiquement.
            </Typography>
            {albums === null ? (
              <Stack spacing={1.5} sx={{ maxWidth: 420 }} aria-busy="true">
                {[0, 1, 2].map((i) => (
                  <Box
                    key={i}
                    className="ob-skeleton"
                    sx={{ height: 56, borderRadius: "10px" }}
                  />
                ))}
                <output className="ob-sr-status">Chargement des albums</output>
              </Stack>
            ) : albums.length === 0 ? (
              <Stack spacing={1.5} sx={{ maxWidth: 480 }}>
                <Typography color="textSecondary">
                  Vos images, vidéos et modèles 3D créés dans les conversations
                  apparaîtront ici après leur enregistrement. L’assistant peut
                  aussi classer d’autres fichiers dans un album nommé.
                </Typography>
                <Button
                  variant="outlined"
                  startIcon={<ChatIcon width={18} height={18} />}
                  onClick={() => onOpenChat?.()}
                  sx={{ alignSelf: "flex-start" }}
                >
                  Ouvrir une conversation
                </Button>
              </Stack>
            ) : (
              <Stack spacing={1}>
                {albums.map((row) => (
                  <Stack
                    key={row.id}
                    direction="row"
                    spacing={1.5}
                    alignItems="center"
                    sx={{
                      p: 1.25,
                      borderRadius: 2,
                      border: 1,
                      borderColor: "divider",
                      "&:hover": { borderColor: "primary.main" },
                    }}
                  >
                    {/* The open action is a real button (Enter/Space work, and
                      the delete control stays a sibling, not nested). */}
                    <Box
                      Element="button"
                      type="button"
                      onClick={() => openAlbum(row.id)}
                      aria-label={`Open album ${row.name}`}
                      sx={{
                        display: "flex",
                        alignItems: "center",
                        gap: 1.5,
                        flex: 1,
                        minWidth: 0,
                        p: 0,
                        border: "none",
                        background: "transparent",
                        color: "inherit",
                        font: "inherit",
                        textAlign: "left",
                        cursor: "pointer",
                        borderRadius: 1,
                        "&:focus-visible": {
                          outline: "2px solid",
                          outlineColor: "primary.main",
                          outlineOffset: 2,
                        },
                      }}
                    >
                      <Box
                        sx={{
                          width: 56,
                          height: 56,
                          borderRadius: 1.5,
                          overflow: "hidden",
                          flexShrink: 0,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: "action.hover",
                        }}
                      >
                        {row.latest?.kind === "image" ? (
                          <img
                            src={row.latest.url}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            style={{
                              width: "100%",
                              height: "100%",
                              objectFit: "cover",
                            }}
                          />
                        ) : (
                          <FolderIcon />
                        )}
                      </Box>
                      <Stack sx={{ flex: 1, minWidth: 0 }}>
                        <Typography sx={{ fontWeight: 600 }}>
                          {row.name}
                        </Typography>
                        <Typography variant="caption" color="textSecondary">
                          {row.count} {row.count === 1 ? "élément" : "éléments"}
                          {row.sessionId ? " · conversation" : ""}
                        </Typography>
                      </Stack>
                    </Box>
                    <IconButton
                      size="small"
                      aria-label={`Delete ${row.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        askDeleteAlbum(row)
                      }}
                    >
                      <DeleteIcon width={18} height={18} />
                    </IconButton>
                  </Stack>
                ))}
              </Stack>
            )}
          </>
        ) : (
          <Stack spacing={1.5}>
            <Stack direction="row" spacing={1} alignItems="center">
              <IconButton
                size="small"
                aria-label="Retour aux albums"
                onClick={closeAlbum}
              >
                <ArrowBackIcon />
              </IconButton>
              <Typography
                variant="subtitle1"
                component="h1"
                sx={{ flex: 1, minWidth: 0 }}
              >
                {album?.name ?? "Album"}
              </Typography>
              <Button
                size="small"
                variant="text"
                startIcon={<DeleteIcon />}
                disabled={!album}
                onClick={() => album && askDeleteAlbum(album)}
              >
                Supprimer l’album
              </Button>
            </Stack>
            <Stack
              direction="row"
              spacing={1}
              sx={{ flexWrap: "wrap", rowGap: 1 }}
            >
              {FILTERS.map((entry) => (
                <Chip
                  key={entry.key}
                  size="small"
                  color={filter === entry.key ? "primary" : undefined}
                  onClick={() => {
                    setFilter(entry.key)
                    if (viewerId) {
                      appliedItemRef.current = ""
                      setViewerId("")
                      pushSearch({ [PARAM_ITEM]: null }, { replace: true })
                    }
                  }}
                >
                  {entry.label}
                </Chip>
              ))}
            </Stack>
            {shown.length === 0 ? (
              <Typography color="textSecondary">
                Rien dans cette vue.
              </Typography>
            ) : (
              <Box
                sx={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))",
                  gap: 1,
                }}
              >
                {shown.map((item) => (
                  <Box
                    key={item.id}
                    Element="button"
                    type="button"
                    onClick={() => openViewer(item.id)}
                    sx={{
                      p: 0,
                      border: 1,
                      borderColor: "divider",
                      borderRadius: 2,
                      overflow: "hidden",
                      cursor: "pointer",
                      background: "transparent",
                      color: "inherit",
                      textAlign: "left",
                    }}
                  >
                    <Box
                      sx={{
                        height: 110,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: "action.hover",
                      }}
                    >
                      {item.kind === "image" ? (
                        <img
                          src={item.url}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          style={{
                            width: "100%",
                            height: "100%",
                            objectFit: "cover",
                          }}
                        />
                      ) : (
                        kindIcon(item.kind)
                      )}
                    </Box>
                    <Typography
                      variant="caption"
                      sx={{
                        display: "block",
                        p: 0.75,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {item.title || item.name}
                    </Typography>
                  </Box>
                ))}
              </Box>
            )}
          </Stack>
        )}
      </Box>

      {current ? (
        <Box
          sx={{
            position: "fixed",
            inset: 0,
            zIndex: 1400,
            display: "flex",
            flexDirection: "column",
            backgroundColor: "background.default",
          }}
        >
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            sx={{ px: 1, py: 0.5, flexShrink: 0 }}
          >
            <IconButton
              size="small"
              aria-label="Fermer la visionneuse"
              onClick={closeViewer}
            >
              <ArrowBackIcon />
            </IconButton>
            <Typography
              variant="subtitle2"
              sx={{
                flex: 1,
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {current.title || current.name}
            </Typography>
            <Typography variant="caption" color="textSecondary">
              {viewerIndex + 1} / {shown.length}
            </Typography>
            <a
              href={current.url}
              download={current.name}
              aria-label={`Télécharger ${current.name}`}
              style={{
                display: "inline-flex",
                alignItems: "center",
                color: "inherit",
              }}
            >
              <DownloadIcon width={18} height={18} />
            </a>
            <IconButton
              size="small"
              aria-label={`Delete ${current.name}`}
              onClick={() => askDeleteItem(current)}
            >
              <DeleteIcon width={18} height={18} />
            </IconButton>
          </Stack>
          <Stack
            direction="row"
            sx={{ flex: 1, minHeight: 0 }}
            alignItems="stretch"
          >
            <IconButton
              aria-label="Précédent"
              disabled={viewerIndex <= 0}
              onClick={() => {
                const prev = shown[viewerIndex - 1]
                if (prev) pageViewer(prev.id)
              }}
              sx={{ flexShrink: 0, alignSelf: "center" }}
            >
              <ArrowBackIcon />
            </IconButton>
            <Box
              sx={{
                flex: 1,
                minWidth: 0,
                minHeight: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                p: 1,
              }}
            >
              {current.kind === "image" ? (
                <img
                  src={current.url}
                  alt={current.title}
                  style={{
                    maxWidth: "100%",
                    maxHeight: "100%",
                    objectFit: "contain",
                  }}
                />
              ) : current.kind === "video" ? (
                // biome-ignore lint/a11y/useMediaCaption: generated clips ship without captions
                <video
                  src={current.url}
                  controls
                  style={{ maxWidth: "100%", maxHeight: "100%" }}
                />
              ) : current.kind === "model3d" ? (
                <Box sx={{ width: "100%", height: "100%", minHeight: 280 }}>
                  <Model3dView src={current.url} alt={current.title} />
                </Box>
              ) : (
                <Stack spacing={1} alignItems="center">
                  <DescriptionIcon width={48} height={48} />
                  <Typography>{current.name}</Typography>
                  <Typography variant="caption" color="textSecondary">
                    {formatBytes(current.bytes)}
                  </Typography>
                  <Button
                    variant="contained"
                    startIcon={<DownloadIcon />}
                    onClick={() => {
                      const link = document.createElement("a")
                      link.href = current.url
                      link.download = current.name
                      link.click()
                    }}
                  >
                    Download
                  </Button>
                </Stack>
              )}
            </Box>
            <IconButton
              aria-label="Suivant"
              disabled={viewerIndex >= shown.length - 1}
              onClick={() => {
                const next = shown[viewerIndex + 1]
                if (next) pageViewer(next.id)
              }}
              sx={{ flexShrink: 0, alignSelf: "center" }}
            >
              <ChevronRightIcon />
            </IconButton>
          </Stack>
        </Box>
      ) : null}

      <AccessibleDialog
        open={Boolean(dropAlbum)}
        onClose={() => !busy && setDropAlbum(null)}
        aria-labelledby={albumTitleId}
      >
        <DialogTitle id={albumTitleId}>Supprimer l’album</DialogTitle>
        <DialogContent>
          <Typography>
            Supprimer {dropAlbum?.name} et ses copies enregistrées?
          </Typography>
          <FormControlLabel
            sx={{ mt: 1 }}
            control={
              <CheckBox
                checked={dropSource}
                onChange={(event) => setDropSource(event.currentTarget.checked)}
              />
            }
            label="Supprimer aussi les fichiers originaux du bureau"
          />
          <Typography variant="caption" color="textSecondary" sx={{ mt: 0.5 }}>
            {dropSource
              ? "Libère l’espace disque du bureau. Les copies enregistrées sont aussi supprimées."
              : "Seules les copies enregistrées sont retirées; les fichiers restent sur le bureau."}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button disabled={busy} onClick={() => setDropAlbum(null)}>
            Annuler
          </Button>
          <Button disabled={busy} onClick={() => void removeAlbum()}>
            Supprimer
          </Button>
        </DialogActions>
      </AccessibleDialog>
      <AccessibleDialog
        open={Boolean(dropItem)}
        onClose={() => !busy && setDropItem(null)}
        aria-labelledby={itemTitleId}
      >
        <DialogTitle id={itemTitleId}>Supprimer l’élément</DialogTitle>
        <DialogContent>
          <Typography>Retirer cette copie enregistrée?</Typography>
          <FormControlLabel
            sx={{ mt: 1 }}
            control={
              <CheckBox
                checked={dropSource}
                onChange={(event) => setDropSource(event.currentTarget.checked)}
              />
            }
            label="Supprimer aussi le fichier original du bureau"
          />
          {dropItem?.sourcePath ? (
            <Typography
              variant="caption"
              color="textSecondary"
              sx={{
                mt: 0.5,
                display: "block",
                wordBreak: "break-all",
              }}
            >
              {dropItem.sourcePath}
            </Typography>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button disabled={busy} onClick={() => setDropItem(null)}>
            Annuler
          </Button>
          <Button disabled={busy} onClick={() => void removeItem()}>
            Supprimer
          </Button>
        </DialogActions>
      </AccessibleDialog>
    </Box>
  )
}
