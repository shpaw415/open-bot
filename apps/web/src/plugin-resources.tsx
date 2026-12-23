import Button from "@shpaw415/mui-lite/Button"
import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  type AppResource,
  EXTENSION_PATTERN,
  RESOURCE_MAX_BYTES,
} from "../../../packages/plugin-kit/src/shell"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api, clientId } from "./api"
import { agentFilePath, workspaceFileSrc } from "./chat-view"
import { overlayDepth } from "./dialog-a11y"
import {
  baseName,
  dirName,
  parseEntries,
  type TreeEntry,
} from "./ide/file-utils"
import type { Command } from "./plugin-commands"
import { listenFrame, sendToFrame } from "./desktop/frame-transport"
import { type DesktopPeer, sameDocument, soleReview } from "./desktop/peer"
import { French, Handoff } from "./plugin-handoff"
import type { PluginTab } from "./plugin-tabs"
import { usePlugins } from "./plugin-ui"
import "./plugin-resources.css"

const ROOT = "/home/agent/workspace"
const DRAG_TYPE = "application/x-openbot-resource"
export type FileResource = Extract<AppResource, { kind: "file" }>
type Pane = 1 | 2
export const ResourcePane = createContext<Pane>(1)
type Destination = { cmd: Command; mode: "open" | "send" }
type DocumentSource =
  | { name: string; from: Pane; path: string }
  | { name: string; from: Pane; media: string; bytes: number }
  | { name: string; from: Pane; file: FileResource; valid?: () => boolean }
type Request =
  | {
      kind: "pickFile" | "pickFolder"
      app: string
      headers?: Record<string, string>
      finish: (value?: AppResource) => void
    }
  | {
      kind: "choose"
      doc: DocumentSource
      finish?: (value?: boolean) => void
      only?: Destination
      preview?: () => void
    }
type Drag = { key: string; doc: DocumentSource }

export function extension(name: string) {
  const file = baseName(name)
  const dot = file.lastIndexOf(".")
  const ext = file.slice(dot).toLowerCase()
  return dot > 0 && EXTENSION_PATTERN.test(ext) ? ext : ""
}

export function destinations(
  commands: Command[],
  name: string,
  preferred?: string,
) {
  const ext = extension(name)
  const items: Destination[] = []
  for (const cmd of commands) {
    if (!cmd.installId || cmd.target.thread) continue
    for (const handler of cmd.handlers ?? []) {
      if (handler.extensions.includes(ext))
        items.push({ cmd, mode: handler.mode })
    }
  }
  return items.sort(
    (a, b) =>
      Number(b.cmd.id === preferred && b.mode === "open") -
      Number(a.cmd.id === preferred && a.mode === "open"),
  )
}

// No plugin-provided path, URL, source identity or URI is ever dereferenced.
export function offeredFile(
  source: string,
  value: unknown,
): FileResource | null {
  if (!value || typeof value !== "object") return null
  const { name, bytes, mime } = value as Partial<FileResource>
  if (
    typeof name !== "string" ||
    !extension(name) ||
    name.length > 255 ||
    /[\\/]/.test(name) ||
    Array.from(name).some((c) => c.charCodeAt(0) < 32) ||
    !(bytes instanceof ArrayBuffer) ||
    bytes.byteLength > RESOURCE_MAX_BYTES
  )
    return null
  return {
    kind: "file",
    uri: `open-bot://resource/${clientId()}`,
    source,
    name,
    bytes,
    mime:
      typeof mime === "string" &&
      /^[\w.+-]+\/[\w.+-]+$/.test(mime) &&
      mime.length <= 100
        ? mime
        : "application/octet-stream",
  }
}

export function workspaceEntries(body: unknown, dir: string) {
  return parseEntries(body, dir).filter(
    (item) =>
      !item.name.startsWith(".") &&
      !/[\\/%?#]/.test(item.name) &&
      item.path === `${dir}/${item.name}` &&
      (item.isDir ||
        (extension(item.name) && agentFilePath(item.path) === item.path)),
  )
}

// Build the link from the host item. Never read the original desktop path
// or trust the item's download URL. Fetch the saved copy only after review.
async function readMedia(doc: Extract<DocumentSource, {media: string}>, signal: AbortSignal) {
  const response = await fetch(`/api/media/items/${encodeURIComponent(doc.media)}/${encodeURIComponent(doc.name)}`, {
    redirect: "error", mode: "same-origin", cache: "no-store", signal,
  })
  if (!response.ok || !response.body || doc.bytes > RESOURCE_MAX_BYTES)
    throw new Error("Unavailable media")
  // The decoded size can differ from Content-Length, or it can be absent.
  const reader = response.body.getReader()
  const buffer = new Uint8Array(doc.bytes)
  let offset = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.length > buffer.length) {
        await reader.cancel()
        throw new Error("Oversized media")
      }
      buffer.set(value, offset)
      offset += value.length
    }
  } finally { reader.releaseLock() }
  if (offset !== doc.bytes) throw new Error("Unavailable media")
  const file = offeredFile("media", { name: doc.name, bytes: buffer.buffer, mime: response.headers.get("content-type")?.split(";")[0] })
  if (!file) throw new Error("Unavailable media")
  return file
}

async function readFile(
  path: string,
  signal: AbortSignal,
  headers?: Record<string, string>,
): Promise<FileResource> {
  if (agentFilePath(path) !== path) throw new Error("Unavailable file")
  const response = await fetch(workspaceFileSrc(path), {
    signal,
    headers,
    cache: headers ? "no-store" : "default",
    redirect: "error",
  })
  if (
    !response.ok ||
    Number(response.headers.get("Content-Length")) > RESOURCE_MAX_BYTES
  )
    throw new Error("Unavailable file")
  const bytes = await response.arrayBuffer()
  const file = offeredFile("workspace", {
    name: baseName(path),
    bytes,
    mime: response.headers.get("content-type")?.split(";")[0],
  })
  if (!file) throw new Error("Unsupported file")
  return file
}

function listFolder(
  dir: string,
  signal: AbortSignal,
  headers?: Record<string, string>,
  retry = 0,
) {
  const params = new URLSearchParams({ directory: ROOT, path: dir })
  return api<unknown>(`/api/opencode/file?${params}`, {
    signal, headers,
    cache: headers ? "no-store" : retry ? "reload" : "default",
    redirect: "error",
  })
}

function Picker({
  folder,
  headers,
  app,
  choose,
  busy,
}: {
  folder: boolean
  headers?: Record<string, string>
  app: string
  choose: (path: string) => void
  busy: boolean
}) {
  const fr = useContext(French)
  const desktop = useContext(Handoff)?.desktop
  const [dir, setDir] = useState(ROOT)
  const [listing, setListing] = useState<TreeEntry[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setListing(null)
    setFailed(false)
    void listFolder(dir, controller.signal, headers, retry)
      .then((body) => {
        if (!Array.isArray(body)) throw new Error("No directory listing")
        if (!controller.signal.aborted) setListing(workspaceEntries(body, dir))
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [dir, retry, headers])
  const entries = listing?.filter((item) => item.isDir || !folder)
  return (
    <>
      <p>
        {folder
          ? fr
            ? "Partager le chemin du dossier avec"
            : "Share the folder path with"
          : fr
            ? "Partager une copie du fichier avec"
            : "Share a copy of the file with"}{" "}
        <strong>{app}</strong>
      </p>
      <div className="ob-resource-path">
        {dir !== ROOT && (
          <Button disabled={busy} onClick={() => setDir(dirName(dir))}>
            ← {fr ? "Retour" : "Back"}
          </Button>
        )}
        <bdi>
          {fr ? "Espace de travail" : "Workspace"}
          {dir.slice(ROOT.length)}
        </bdi>
      </div>
      {failed ? (
        <Button onClick={() => setRetry(retry + 1)}>
          {fr ? "Réessayer" : "Retry loading folder"}
        </Button>
      ) : !entries ? (
        <output>{fr ? "Chargement…" : "Loading…"}</output>
      ) : (
        <>
          <div className="ob-resource-list">
            {entries.map((item) => (
              <button
                key={item.path}
                type="button"
                disabled={busy}
                onClick={(event) => {
                  if (
                    desktop &&
                    (!event.isTrusted || !soleReview(event.currentTarget))
                  )
                    return
                  if (item.isDir) setDir(item.path)
                  else choose(item.path)
                }}
              >
                <bdi>{item.name}</bdi>
                {item.isDir ? " →" : ""}
              </button>
            ))}
            {!entries.length && (
              <p>{fr ? "Aucun élément disponible" : "No matching items"}</p>
            )}
          </div>
          {folder && (
            <Button
              variant="contained"
              disabled={busy}
              onClick={(event) => {
                if (
                  desktop &&
                  (!event.isTrusted || !soleReview(event.currentTarget))
                )
                  return
                choose(dir)
              }}
            >
              {fr ? "Choisir ce dossier" : "Choose this folder"}
            </Button>
          )}
        </>
      )}
    </>
  )
}

type Broker = {
  commands: Command[]
  request: (item: Request) => boolean
  cancel: (item: Request) => void
  drag: (item: Drag | null) => void
  endDrag: (key: string, point?: { x: number; y: number }) => void
  preferred: (name: string) => string | undefined
}
const Resources = createContext<Broker | null>(null)

export function ResourceProvider({
  commands,
  open,
  children,
}: {
  commands: Command[]
  open: (url: string, width: number | null, from: Pane) => boolean
  children: ReactNode
}) {
  const host = useContext(Handoff)
  const fr = useContext(French)
  const { fileDefaults, refresh } = usePlugins()
  const [request, setRequest] = useState<Request | null>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const dragBar = useRef<HTMLDivElement>(null)
  const activeDrag = useRef(drag)
  activeDrag.current = drag
  const current = useRef<Request | null>(null)
  const pending = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const close = useCallback((item: Request, answer?: AppResource | boolean) => {
    if (current.current !== item) return
    current.current = null
    pending.current?.abort()
    pending.current = null
    setBusy(false)
    setRequest(null)
    if (item.kind === "choose")
      item.finish?.(answer === true ? true : undefined)
    else item.finish(typeof answer === "object" ? answer : undefined)
  }, [])
  const broker = useMemo<Broker>(
    () => ({
      commands,
      preferred: (name) =>
        fileDefaults?.find(
          (setting) => setting.key === `file:${extension(name)}`,
        )?.name,
      request(item) {
        if (current.current || overlayDepth() || document.hidden) return false
        current.current = item
        setError("")
        setRequest(item)
        return true
      },
      cancel: close,
      drag: setDrag,
      endDrag(key, point) {
        if (activeDrag.current?.key !== key) return
        // Chromium can suppress the parent's drop event for sandboxed
        // frames. The end point may select a review, never send the file.
        if (point && dragBar.current) {
          const button = document
            .elementFromPoint(point.x, point.y)
            ?.closest("button")
          if (button && dragBar.current.contains(button)) button.click()
        }
        setDrag(null)
      },
    }),
    [commands, fileDefaults, close],
  )
  useEffect(() => {
    if (!request) return
    const timer = setTimeout(() => close(request), 120_000)
    return () => clearTimeout(timer)
  }, [request, close])
  useEffect(() => {
    if (!drag) return
    const clear = () => setDrag(null)
    const timer = setTimeout(clear, 30000)
    window.addEventListener("dragend", clear)
    window.addEventListener("drop", clear)
    return () => {
      clearTimeout(timer)
      window.removeEventListener("dragend", clear)
      window.removeEventListener("drop", clear)
    }
  }, [drag])
  useEffect(
    () => () => {
      pending.current?.abort()
    },
    [],
  )
  const doc = request?.kind === "choose" ? request.doc : null
  const setting =
    doc &&
    fileDefaults?.find((item) => item.key === `file:${extension(doc.name)}`)
  const choices = (source: DocumentSource) =>
    destinations(commands, source.name, broker.preferred(source.name)).filter(
      ({ cmd }) =>
        !("file" in source) || cmd.target.pluginId !== source.file.source,
    )
  const targets =
    request?.kind === "choose"
      ? choices(request.doc).filter(
          (item) =>
            !request.only ||
            (item.cmd.id === request.only.cmd.id &&
              item.mode === request.only.mode &&
              item.cmd.installId === request.only.cmd.installId &&
              item.cmd.frameRevision === request.only.cmd.frameRevision),
        )
      : []
  const latest = useRef(commands)
  latest.current = commands
  async function choose(item: Request, path: string, target?: Destination) {
    if (!host || current.current !== item || pending.current) return
    if (
      item.kind === "choose" &&
      "file" in item.doc &&
      item.doc.valid &&
      !item.doc.valid()
    )
      return close(item)
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setError("")
    try {
      if (item.kind === "pickFolder") {
        // A directory may have been left open across a session change.
        if (item.headers) {
          const listing = await listFolder(path, controller.signal, item.headers)
          if (!Array.isArray(listing)) throw new Error("No directory listing")
        }
        return close(item, {
          kind: "folder",
          name: baseName(path),
          path,
          source: "workspace",
          uri: `open-bot://resource/${clientId()}`,
        })
      }
      const file =
        item.kind === "choose" && "file" in item.doc
          ? item.doc.file
          : item.kind === "choose" && "media" in item.doc
            ? await readMedia(item.doc, controller.signal)
            : await readFile(path, controller.signal, item.kind !== "choose" ? item.headers : undefined)
      if (controller.signal.aborted) return
      if (item.kind !== "choose") return close(item, file)
      if (!target || !latest.current.includes(target.cmd))
        throw new Error("App changed")
      const url = host.stage(target.cmd, "", {
        kind: "resource",
        mode: target.mode,
        resource: file,
      })
      if (!url || !open(url, target.cmd.target.width, item.doc.from)) {
        const shareId = new URLSearchParams(url.split("?")[1]).get("obshare")
        if (shareId) host.discard(shareId)
        return close(item)
      }
      close(item, true)
    } catch {
      if (!controller.signal.aborted)
        setError(
          fr
            ? "Impossible d’ouvrir ce fichier. Vérifiez le fichier et réessayez."
            : "Couldn’t open this file. Check the file and try again.",
        )
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setBusy(false)
      }
    }
  }
  async function prefer(alias?: string) {
    if (!setting || busy) return
    setBusy(true)
    setError("")
    try {
      const body =
        alias === undefined
          ? { action: "undo", undoId: setting.undoId }
          : { action: "set", key: setting.key, expected: setting.name, alias }
      await api("/api/plugins/overrides", {
        method: "POST",
        body: JSON.stringify(body),
      })
    } catch {
      setError(
        fr
          ? "Impossible d’enregistrer ce choix."
          : "Couldn’t save this preference.",
      )
    } finally {
      await refresh()
      setBusy(false)
    }
  }
  const title = doc
    ? doc.name
    : request?.kind === "pickFolder"
      ? fr
        ? "Choisir un dossier"
        : "Choose a folder"
      : fr
        ? "Choisir un fichier"
        : "Choose a file"
  return (
    <Resources.Provider value={broker}>
      {children}
      {drag && (
        <div className="ob-resource-drop" ref={dragBar}>
          <strong>
            {fr ? "Déposer ici" : "Drop here"} · <bdi>{drag.doc.name}</bdi>
          </strong>
          {choices(drag.doc).map((target) => (
            <button
              key={`${target.mode}:${target.cmd.id}`}
              type="button"
              onClick={() => {
                broker.request({ kind: "choose", doc: drag.doc, only: target })
                setDrag(null)
              }}
              onDragOver={(event) => {
                event.preventDefault()
                event.dataTransfer.dropEffect = "copy"
              }}
              onDrop={(event) => {
                event.preventDefault()
                if (event.dataTransfer.getData(DRAG_TYPE) === drag.key)
                  event.currentTarget.click()
                else setDrag(null)
              }}
            >
              {target.mode === "open"
                ? fr
                  ? "Ouvrir avec"
                  : "Open with"
                : fr
                  ? "Envoyer à"
                  : "Send to"}{" "}
              · {target.cmd.target.pluginName} · {target.cmd.title}
            </button>
          ))}
          {!choices(drag.doc).length && (
            <span>
              {fr ? "Aucune application compatible" : "No compatible app"}
            </span>
          )}
        </div>
      )}
      {request && (
        <AccessibleDialog
          open
          uiProtected
          aria-label={title}
          onClose={() => close(request)}
          sx={{ zIndex: 1800 }}
          slotProps={{ paper: { style: { width: "min(480px,94vw)" } } }}
        >
          <DialogTitle>
            <bdi>{title}</bdi>
          </DialogTitle>
          <DialogContent>
            {error && <p role="alert">{error}</p>}
            {request.kind !== "choose" ? (
              <Picker
                folder={request.kind === "pickFolder"}
                headers={request.headers}
                app={request.app}
                busy={busy}
                choose={(path) => void choose(request, path)}
              />
            ) : (
              <>
                <p>
                  {fr
                    ? "L’application recevra une copie du fichier."
                    : "The app will receive a copy of this file."}
                </p>
                {request.preview && (
                  <Button
                    disabled={busy}
                    onClick={() => {
                      close(request)
                      request.preview?.()
                    }}
                  >
                    {fr ? "Aperçu Open-bot" : "Preview in Open-bot"}
                  </Button>
                )}
                {!targets.length && (
                  <output>
                    {fr
                      ? "Aucune application compatible."
                      : "No compatible app is available."}
                  </output>
                )}
                {(["open", "send"] as const).map((mode) => {
                  const group = targets.filter((item) => item.mode === mode)
                  if (!group.length) return null
                  return (
                    <div key={mode} className="ob-resource-list">
                      <strong>
                        {mode === "open"
                          ? fr
                            ? "Ouvrir avec"
                            : "Open with"
                          : fr
                            ? "Envoyer à"
                            : "Send to"}
                      </strong>
                      {group.map((target) => (
                        <button
                          key={target.cmd.id}
                          type="button"
                          disabled={busy}
                          onClick={(e) => {
                            if (
                              !e.isTrusted ||
                              (host?.desktop && !soleReview(e.currentTarget))
                            )
                              return
                            void choose(
                              request,
                              "path" in request.doc ? request.doc.path : "",
                              target,
                            )
                          }}
                        >
                          {target.cmd.target.pluginName} · {target.cmd.title}{" "}
                          {mode === "open" &&
                            target.cmd.id === setting?.name &&
                            (fr ? "(par défaut)" : "(default)")}
                        </button>
                      ))}
                    </div>
                  )
                })}
                {setting && !request.only && "path" in request.doc && (
                  <div className="ob-resource-path">
                    <label>
                      {fr ? "Application préférée" : "Preferred app"} ·{" "}
                      {extension(request.doc.name)}{" "}
                      <select
                        value={setting.name}
                        disabled={busy}
                        onChange={(event) => void prefer(event.target.value)}
                      >
                        <option value="default">Open-bot</option>
                        {targets
                          .filter((item) => item.mode === "open")
                          .map(({ cmd }) => (
                            <option key={cmd.id} value={cmd.id}>
                              {cmd.target.pluginName} · {cmd.title}
                            </option>
                          ))}
                      </select>
                    </label>
                    {setting.undoId && (
                      <Button onClick={() => void prefer()} disabled={busy}>
                        {fr ? "Annuler le changement" : "Undo change"}
                      </Button>
                    )}
                  </div>
                )}
              </>
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => close(request)}>
              {fr ? "Annuler" : "Cancel"}
            </Button>
          </DialogActions>
        </AccessibleDialog>
      )}
    </Resources.Provider>
  )
}

export function usePreferredViewer() {
  const broker = useContext(Resources)
  const from = useContext(ResourcePane)
  return useCallback(
    (path: string, preview: () => void) => {
      if (!broker || agentFilePath(path) !== path) return false
      const preferred = broker.preferred(path)
      if (!preferred || preferred === "default") return false
      const name = baseName(path)
      if (
        !destinations(broker.commands, name).some(
          (t) => t.mode === "open" && t.cmd.id === preferred,
        )
      )
        return false
      return broker.request({
        kind: "choose",
        doc: { name, from, path },
        preview,
      })
    },
    [broker, from],
  )
}

export function MediaFileActions({ item }: {item: {id: string; name: string; bytes: number}}) {
  const broker = useContext(Resources)
  const from = useContext(ResourcePane)
  const fr = useContext(French)
  const {id, name, bytes} = item
  if (!broker || !/^[a-z0-9_-]+$/i.test(id) || !Number.isSafeInteger(bytes) ||
    bytes <= 0 || bytes > RESOURCE_MAX_BYTES || name !== baseName(name) ||
    !destinations(broker.commands, name).length) return null
  return <button type="button" onClick={() =>
    broker.request({ kind:"choose", doc:{name, from, media:id, bytes} })
  }>{fr ? "Ouvrir avec / Envoyer à…" : "Open with / Send to…"}</button>
}

export function FileActions({ path }: { path: string }) {
  const broker = useContext(Resources)
  const from = useContext(ResourcePane)
  const fr = useContext(French)
  if (!broker || agentFilePath(path) !== path) return null
  const doc = { path, from, name: baseName(path) }
  const preferred = broker.preferred(path)
  const targets = destinations(broker.commands, path, preferred)
  if (!targets.length) return null
  const main = targets.find((t) => t.mode === "open" && t.cmd.id === preferred)
  return (
    <div className="ob-resource-path">
      <button
        type="button"
        draggable
        onDragStart={(event) => {
          const key = clientId()
          event.dataTransfer.setData(DRAG_TYPE, key)
          event.dataTransfer.effectAllowed = "copy"
          broker.drag({ key, doc })
        }}
        onClick={() => broker.request({ kind: "choose", doc })}
      >
        {fr ? "Ouvrir avec / Envoyer à…" : "Open with / Send to…"}
      </button>
      {main && (
        <button
          type="button"
          onClick={() => broker.request({ kind: "choose", doc, only: main })}
        >
          {fr ? "Ouvrir dans" : "Open in"} {main.cmd.target.pluginName}
        </button>
      )}
    </div>
  )
}

export function useResourceFrame(
  tab: PluginTab,
  frame: RefObject<HTMLIFrameElement | null>,
  src: string,
  peer?: DesktopPeer,
) {
  const owner = useRef(peer)
  owner.current = peer
  const broker = useContext(Resources)
  const from = useContext(ResourcePane)
  const latest = useRef(broker)
  latest.current = broker
  const capabilities = tab.resources?.join(",") ?? ""
  useEffect(() => {
    if (!src || peer?.visible === false || peer?.focused === false) return
    const features = capabilities.split(",")
    let dragging = ""
    let pending: Request | undefined
    function clear() {
      if (pending) latest.current?.cancel(pending)
      if (dragging) latest.current?.endDrag(dragging)
      dragging = ""
    }
    const receive = (event: MessageEvent) => {
      const source = frame.current?.contentWindow
      const data = event.data
      const host = latest.current
      if (
        !host ||
        !source ||
        event.source !== source ||
        data?.source !== "open-bot-frame" ||
        typeof data.type !== "string"
      )
        return
      if (data.type === "ob-ready") return clear()
      if (!data.type.startsWith("resource-")) return
      const handle = owner.current?.handle()
      if (owner.current && (!handle || !owner.current.active())) return clear()
      const valid = owner.current
        ? () => !!owner.current?.active() && sameDocument(owner.current, handle)
        : undefined
      const kind = data.type.slice(9)
      if (kind === "dragend") {
        if (!dragging || data.key !== dragging) return
        const rect = frame.current?.getBoundingClientRect()
        host.endDrag(
          dragging,
          rect && Number.isFinite(data.x) && Number.isFinite(data.y)
            ? { x: rect.left + data.x, y: rect.top + data.y }
            : undefined,
        )
        dragging = ""
        return
      }
      const file =
        kind === "drag" || kind === "share"
          ? offeredFile(tab.pluginId, data.file)
          : null
      const allowed =
        features.includes(kind === "drag" ? "share" : kind) &&
        !document.hidden &&
        !frame.current?.closest("[hidden]")
      if (kind === "drag") {
        if (
          allowed &&
          file &&
          typeof data.key === "string" &&
          data.key &&
          data.key.length <= 64
        ) {
          dragging = data.key
          host.drag({
            key: data.key,
            doc: { from, name: file.name, file, valid },
          })
        }
        return
      }
      if (typeof data.id !== "string" || !data.id) return
      function reply(value?: AppResource | boolean, code = "cancelled") {
        if (
          source &&
          source === frame.current?.contentWindow &&
          sameDocument(owner.current, handle) &&
          (!owner.current || value === undefined || owner.current.active())
        )
          sendToFrame(
            source,
            {
              source: "open-bot-shell",
              id: data.id,
              ok: value !== undefined,
              value,
              error: value === undefined ? { code, message: code } : undefined,
            },
            "*",
          )
      }
      if (!allowed || pending) return reply(undefined, "unavailable")
      const finish = (value?: AppResource | boolean) => {
        pending = undefined
        reply(value)
      }
      if (kind === "pickFile" || kind === "pickFolder")
        pending = {
          kind, app: tab.pluginName, finish,
          headers: handle ? {
            "x-open-bot-desktop-handle": handle,
            "x-open-bot-plugin-id": tab.pluginId,
          } : undefined,
        }
      else if (kind === "share" && file)
        pending = {
          kind: "choose",
          doc: { from, name: file.name, file, valid },
          finish,
        }
      else return reply(undefined, "invalid_resource")
      if (!host.request(pending)) finish()
    }
    const off = listenFrame(frame, receive)
    return () => {
      off()
      clear()
    }
  }, [
    src,
    frame,
    tab.pluginId,
    tab.pluginName,
    capabilities,
    from,
    peer?.focused,
    peer?.visible,
  ])
}
