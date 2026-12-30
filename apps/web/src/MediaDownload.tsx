import { useDashboardText } from "./dashboard-language"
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
import { createPortal } from "react-dom"
import { useBackLayer } from "./back-nav"
import { CloseIcon, DownloadIcon, FullscreenIcon } from "./icons"
import { watchNear } from "./near-viewport"

export type MediaSize = { width: number | null; height: number | null }

/**
 * What the open thread knows about its media. A chat with many images used
 * to request every one at open; under this scope an image starts loading
 * only near the viewport, only once the thread's snapshot manifest has
 * settled (that manifest is what decides its final URL), inside a box
 * reserved from the pixel size the manifest carries.
 */
export type MediaScope = {
  /** False until this visit's snapshot manifest settled. */
  ready: boolean
  /** Pixel size known for a URL, or null when the image itself is the first to tell. */
  sizeOf: (src: string) => MediaSize | null
  /** Chat-size copy of a snapshot URL, or null to show the original. */
  thumbOf: (src: string) => string | null
  /** A snapshot URL failed: the thread forgets it and asks for its manifest again. */
  reportBroken: (src: string) => void
}

const EVERY_MEDIA: MediaScope = {
  ready: true,
  sizeOf: () => null,
  thumbOf: () => null,
  reportBroken: () => {},
}
const MediaScopeContext = createContext<MediaScope>(EVERY_MEDIA)
export const MediaScopeProvider = MediaScopeContext.Provider

/** Box reserved for media whose pixel size is unknown until it loads (16:10). */
export const UNKNOWN_MEDIA = { width: 960, height: 600 }

/**
 * Served from the desktop by path rather than from the snapshot store.
 * Such a URL is provisional: the manifest still being fetched may pin the
 * same media to a snapshot, so the load waits for it — starting on the
 * live URL downloaded every image twice.
 */
export function isLiveWorkspaceSrc(src: string): boolean {
  return /^\/api\/workspace\/(?:image|video|model3d|file)\?/.test(src)
}

/**
 * A transparent stand-in with exactly the image's pixel size. An empty
 * box sizes a bubble that shrinks to its content differently from a
 * loaded image; a real image of the right size does not, so the box it
 * holds is the one the picture will occupy.
 */
export function holdingSource(size: MediaSize): string {
  const width = size.width ?? UNKNOWN_MEDIA.width
  const height = size.height ?? UNKNOWN_MEDIA.height
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`,
  )}`
}

/** Whether media at `src` may start loading under the current scope. */
export function mediaMayLoad(scope: MediaScope, src: string): boolean {
  return scope.ready || !isLiveWorkspaceSrc(src)
}

/**
 * True once the element has been near the viewport — and stays true, so
 * a scrolled-away image keeps its place and is not fetched again (see
 * near-viewport.ts). Media inside a hidden tab (a display:none panel)
 * never becomes near: an unseen view downloads nothing.
 */
export function useNearViewport<T extends Element>(): [
  RefObject<T | null>,
  boolean,
] {
  const ref = useRef<T | null>(null)
  const [near, setNear] = useState(false)
  useEffect(() => {
    const element = ref.current
    if (!element || near) return
    return watchNear(element, () => setNear(true))
  }, [near])
  return [ref, near]
}

/**
 * Loads its media only near the viewport. Its box is reserved by a
 * fixed-size stand-in (a percentage width would collapse inside a
 * bubble that shrinks to its content).
 */
export function DeferredMedia({
  src,
  className = "",
  children,
}: {
  /** The media's URL: a live one waits for the thread's manifest (see mediaMayLoad). */
  src: string
  className?: string
  children: ReactNode
}) {
  const scope = useContext(MediaScopeContext)
  const [ref, near] = useNearViewport<HTMLSpanElement>()
  return (
    <span
      ref={ref}
      className={`ob-media-wrap ob-media-deferred${className ? ` ${className}` : ""}`}
    >
      {near && mediaMayLoad(scope, src) ? children : null}
    </span>
  )
}

export function downloadName(src: string): string {
  try {
    const url = new URL(src, window.location.origin)
    // URLSearchParams has already decoded a workspace path. Decode only
    // URL path segments, so a literal percent survives the download.
    const path = url.searchParams.get("path")
    const name =
      path === null
        ? decodeURIComponent(url.pathname.split("/").pop() ?? "")
        : path.split("/").pop()
    return name || "download"
  } catch {
    return "download"
  }
}

/**
 * Hover download button for chat media (images, 3D models). The href must be
 * same-origin so the `download` attribute forces a file save instead of a
 * navigation.
 */
export function MediaDownloadButton({ src }: { src: string }) {
  const { tr } = useDashboardText()
  const name = downloadName(src)
  return (
    <a
      className="ob-dl-btn"
      href={src}
      download={name}
      title={tr("Download {0}", name)}
      aria-label={tr("Download {0}", name)}
    >
      <DownloadIcon width={16} height={16} />
    </a>
  )
}

function isVideoSrc(src: string): boolean {
  return /\.(mp4|webm)$/i.test(src)
}

/**
 * Full-viewport media lightbox. It is a real history layer: opening pushes
 * one entry, so the system/browser Back button (and Forward) closes and
 * reopens it like a native photo viewer; backdrop tap, ✕ and Escape take
 * the same close path and consume that entry.
 */
function useLightbox() {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  const reopen = useCallback(() => setOpen(true), [])
  useBackLayer(open, close, { name: "lightbox", reopen })

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false)
    }
    window.addEventListener("keydown", onKey)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      window.removeEventListener("keydown", onKey)
      document.body.style.overflow = previousOverflow
    }
  }, [open])

  return { open, setOpen, close }
}

function LightboxPortal({
  src,
  alt,
  onClose,
}: {
  src: string
  alt: string
  onClose: () => void
}) {
  const { tr } = useDashboardText()
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const video = isVideoSrc(src)
  // The full-screen copy is a fresh load (workspace/media URLs are
  // no-store and proxied through the desktop), so it can lag or fail
  // after the thumbnail already painted. Track it: a pending or broken
  // image must never read as a silent black screen with only the ✕.
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    video ? "ready" : "loading",
  )
  const [attempt, setAttempt] = useState(0)
  const imgRef = useRef<HTMLImageElement | null>(null)
  useEffect(() => {
    closeRef.current?.focus()
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: src/attempt are retrigger keys — the body re-checks the remounted img element
  useEffect(() => {
    if (video) return
    setStatus("loading")
    // A cached image can complete before React's load handler attaches;
    // settle from the element itself so the status cannot stick.
    const img = imgRef.current
    if (img?.complete) setStatus(img.naturalWidth > 0 ? "ready" : "error")
  }, [src, attempt, video])
  return createPortal(
    <div
      className="ob-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={tr("Full screen media")}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose()
      }}
    >
      <button
        ref={closeRef}
        type="button"
        className="ob-lightbox-close"
        onClick={onClose}
        title={tr("Close full screen")}
        aria-label={tr("Close full screen")}
      >
        <CloseIcon width={20} height={20} />
      </button>
      {video ? (
        // biome-ignore lint/a11y/useMediaCaption: generated clips ship without captions
        <video src={src} controls autoPlay />
      ) : status === "error" ? null : (
        <img
          key={`${src}:${attempt}`}
          ref={imgRef}
          src={src}
          alt={alt}
          onLoad={() => setStatus("ready")}
          onError={() => setStatus("error")}
        />
      )}
      {video || status === "ready" ? null : (
        <div className="ob-lightbox-status">
          {status === "error" ? (
            <div className="ob-lightbox-error" role="alert">
              <span>{tr("This image could not be loaded.")}</span>
              <span className="ob-lightbox-error-actions">
                <button
                  type="button"
                  className="ob-lightbox-action"
                  onClick={() => setAttempt((n) => n + 1)}
                >
                  {tr("Retry")}
                </button>
                <a
                  className="ob-lightbox-action"
                  href={src}
                  download={downloadName(src)}
                >
                  {tr("Download")}
                </a>
              </span>
            </div>
          ) : (
            <output>{tr("Loading…")}</output>
          )}
        </div>
      )}
    </div>,
    document.body,
  )
}

export function MediaFullscreenButton({
  src,
  alt = "",
}: {
  src: string
  alt?: string
}) {
  const { tr } = useDashboardText()
  const { open, setOpen, close } = useLightbox()
  return (
    <>
      <button
        type="button"
        className="ob-dl-btn ob-fs-btn"
        onClick={() => setOpen(true)}
        title={tr("View full screen")}
        aria-label={tr("View full screen")}
      >
        <FullscreenIcon width={16} height={16} />
      </button>
      {open ? <LightboxPortal src={src} alt={alt} onClose={close} /> : null}
    </>
  )
}

/**
 * An image rendered as a real button that opens the same full-screen
 * lightbox (keyboard, Escape and Back included). The caller styles the
 * button box; the image fills it. Used where the preview itself is the
 * control and needs its own label, e.g. composer attachment tiles.
 */
export function LightboxImageButton({
  src,
  alt = "",
  label,
  className,
}: {
  src: string
  alt?: string
  label: string
  className?: string
}) {
  const { open, setOpen, close } = useLightbox()
  return (
    <>
      <button
        type="button"
        className={className}
        onClick={() => setOpen(true)}
        title={label}
        aria-label={label}
      >
        <img src={src} alt="" />
      </button>
      {open ? <LightboxPortal src={src} alt={alt} onClose={close} /> : null}
    </>
  )
}

const SNAPSHOT_PREFIX = "/api/workspace/snapshot/"

/**
 * Chat image with app-style tap behavior: tapping the image itself opens
 * the lightbox (hover buttons do not exist on touch screens); download
 * and fullscreen buttons ride along for pointer users. Its box comes from
 * the snapshot manifest; the bytes are requested only near the viewport.
 */
export function MediaImage({ src, alt = "" }: { src: string; alt?: string }) {
  const { tr } = useDashboardText()
  const scope = useContext(MediaScopeContext)
  const { open, setOpen, close } = useLightbox()
  const [ref, near] = useNearViewport<HTMLSpanElement>()
  const [loaded, setLoaded] = useState<MediaSize | null>(null)
  const [failed, setFailed] = useState(false)
  const [whole, setWhole] = useState(false)
  // A replaced URL (its snapshot was pruned) is a new image, not a failed one.
  const [forSrc, setForSrc] = useState(src)
  if (forSrc !== src) {
    setForSrc(src)
    setFailed(false)
    setLoaded(null)
    setWhole(false)
  }
  // The thumbnail is what chat shows; the original is a click away.
  const thumb = whole ? null : scope.thumbOf(src)
  const shown = thumb ?? src
  const known = scope.sizeOf(src)
  const box = loaded ?? scope.sizeOf(shown) ?? known ?? UNKNOWN_MEDIA
  const show = near && mediaMayLoad(scope, src)
  // The placeholder lasts only as long as the image, even for threads
  // containing many different pixel sizes.
  const { width, height } = box
  const placeholder = useMemo(
    () => (show ? undefined : holdingSource({ width, height })),
    [show, width, height],
  )
  if (failed)
    return (
      <span
        className="ob-media-broken"
        role="img"
        aria-label={alt || tr("Image unavailable")}
      >
        {alt || tr("This image could not be loaded.")}
      </span>
    )
  return (
    <span
      ref={ref}
      className={`ob-media-wrap${loaded ? "" : " ob-media-loading"}`}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the adjacent fullscreen button is the keyboard path to the same lightbox */}
      <img
        src={placeholder ?? shown}
        alt={alt}
        width={box.width ?? UNKNOWN_MEDIA.width}
        height={box.height ?? UNKNOWN_MEDIA.height}
        className={`ob-media-tap${loaded || known ? "" : " ob-media-unseen"}`}
        decoding="async"
        onLoad={(event) => {
          if (!show) return
          const image = event.currentTarget
          if (image.naturalWidth > 0 && image.naturalHeight > 0)
            setLoaded({
              width: image.naturalWidth,
              height: image.naturalHeight,
            })
        }}
        onError={() => {
          if (!show) return
          // A thumbnail that cannot be read falls back to the original;
          // an original that cannot is the snapshot's own failure.
          if (thumb) setWhole(true)
          else {
            setFailed(true)
            if (src.startsWith(SNAPSHOT_PREFIX)) scope.reportBroken(src)
          }
        }}
        onClick={() => setOpen(true)}
      />
      <MediaDownloadButton src={src} />
      <button
        type="button"
        className="ob-dl-btn ob-fs-btn"
        onClick={() => setOpen(true)}
        title={tr("View full screen")}
        aria-label={tr("View full screen")}
      >
        <FullscreenIcon width={16} height={16} />
      </button>
      {open ? <LightboxPortal src={src} alt={alt} onClose={close} /> : null}
    </span>
  )
}
