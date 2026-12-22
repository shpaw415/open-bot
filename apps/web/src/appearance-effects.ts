import type { useAppearance } from "./appearance-context"
import { overlayDepth } from "./dialog-a11y"
import { readNotifySound, registerNotifyCue } from "./notify-sound"

type Appearance = ReturnType<typeof useAppearance>
const blocked =
  '[data-ob-ui-protected="true"], [data-ob-ui-overlay], [inert], iframe, input, textarea, [contenteditable], .ob-split-divider, [draggable="true"]'
const overlay =
  'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], .ob-uc-banner, .ob-private'
const busy =
  '.cp-dock, .tour-voice, [data-ob-recording="true"], [data-ob-speaking="true"]'

function eligible(target: EventTarget | null) {
  if (!(target instanceof Element) || document.hidden || overlayDepth())
    return false
  return (
    target.isConnected &&
    !!target.closest(".ob-header,.ob-side-nav,.ob-chat-log,.ob-composer") &&
    !target.closest(blocked) &&
    !document.querySelector(overlay)
  )
}

// Play a single host-generated note on trusted navigation or an allowed alert.
// Never queue a sound to run later after the AudioContext resumes.
function chime(settings: NonNullable<Appearance["sounds"]>) {
  let audio: AudioContext | undefined
  let next = 0
  const volume = Math.min(0.5, Math.max(0, settings.volume ?? 0.15))
  function play() {
    if (
      !volume ||
      document.hidden ||
      overlayDepth() ||
      document.querySelector(overlay) ||
      document.querySelector(busy)
    )
      return false
    try {
      audio ??= new window.AudioContext()
      if (audio.state !== "running") {
        void audio.resume().catch(() => {})
        return false
      }
      const start = audio.currentTime
      const note = audio.createOscillator()
      const gain = audio.createGain()
      const arcade = settings.preset === "arcade"
      const bell = settings.preset === "bell"
      note.type = arcade ? "triangle" : "sine"
      note.frequency.value = bell ? 880 : arcade ? 523 : 392
      if (arcade) note.frequency.setValueAtTime(784, start + 0.04)
      const end = start + (bell ? 0.18 : 0.1)
      gain.gain.setValueAtTime(0, start)
      gain.gain.linearRampToValueAtTime(volume * 0.25, start + 0.007)
      gain.gain.exponentialRampToValueAtTime(0.0001, end)
      note.connect(gain)
      gain.connect(audio.destination)
      note.start(start)
      note.stop(end)
      return true
    } catch {
      // A missing or blocked audio device must not break a native alert.
      return false
    }
  }
  function navigate(event: MouseEvent) {
    if (!event.isTrusted || event.button !== 0 || performance.now() < next)
      return
    const target = event.target
    if (
      !(target instanceof Element) ||
      !target.closest(".ob-nav-item,.ob-header-brand") ||
      !eligible(target) ||
      !readNotifySound()
    )
      return
    next = performance.now() + 240
    play()
  }
  const { events = "navigation" } = settings
  const release =
    events === "notifications" || events === "both"
      ? registerNotifyCue(play)
      : undefined
  if (events === "navigation" || events === "both")
    document.addEventListener("click", navigate, true)
  return () => {
    release?.()
    document.removeEventListener("click", navigate, true)
    void audio?.close().catch(() => {})
  }
}

// The OS pointer remains visible, including its native hotspot, resize and
// text selection states. The animated decoration never receives input.
function decorate(cursor: NonNullable<Appearance["cursor"]>) {
  const { shape = "default", effect = "none" } = cursor
  if (shape === "default" && effect === "none") return
  const layer = document.createElement("div")
  layer.className = "ob-skin-pointer"
  layer.setAttribute("aria-hidden", "true")
  const marker = document.createElement("i")
  marker.dataset.shape = shape
  marker.hidden = true
  layer.append(marker)
  document.body.append(layer)
  let frame = 0
  let next = 0
  function clear() {
    cancelAnimationFrame(frame)
    frame = 0
    marker.hidden = true
    layer.replaceChildren(marker)
  }
  function draw(event: PointerEvent) {
    const { clientX: x, clientY: y, target } = event
    if (
      event.pointerType !== "mouse" ||
      !event.isTrusted ||
      event.buttons > 1 ||
      (event.buttons === 1 && event.type === "pointermove") ||
      !(target instanceof HTMLElement || target instanceof SVGElement) ||
      !eligible(target) ||
      x >= document.documentElement.clientWidth ||
      y >= document.documentElement.clientHeight
    ) {
      clear()
      return
    }
    // A nested scrollbar can report its scroll container as the target.
    if (
      target instanceof HTMLElement &&
      target.offsetWidth &&
      target.clientWidth &&
      target.offsetWidth > target.clientWidth + 3 &&
      event.offsetX >= target.clientWidth
    )
      return clear()
    if (
      target instanceof HTMLElement &&
      target.offsetHeight &&
      target.clientHeight &&
      target.offsetHeight > target.clientHeight + 3 &&
      event.offsetY >= target.clientHeight
    )
      return clear()
    const transform = `translate3d(${x}px,${y}px,0)`
    marker.style.transform = transform
    marker.hidden = shape === "default"
    const trail = effect === "trail"
    if (
      effect === "none" ||
      trail !== (event.type === "pointermove") ||
      performance.now() < next ||
      layer.childElementCount >= 10
    )
      return
    next = performance.now() + (trail ? 42 : 100)
    const flash = document.createElement("i")
    flash.dataset.effect = effect
    flash.style.transform = transform
    flash.addEventListener("animationend", () => flash.remove(), { once: true })
    layer.append(flash)
  }
  function pointer(event: PointerEvent) {
    cancelAnimationFrame(frame)
    if (event.type === "pointerdown") draw(event)
    else frame = requestAnimationFrame(() => draw(event))
  }
  const events = [
    "pointercancel",
    "dragstart",
    "scroll",
    "visibilitychange",
  ] as const
  function leave(event: PointerEvent) {
    if (
      event.relatedTarget === null ||
      (event.relatedTarget instanceof Element &&
        event.relatedTarget.closest(blocked))
    )
      clear()
  }
  window.addEventListener("blur", clear)
  for (const key of events) window.addEventListener(key, clear, true)
  document.addEventListener("pointerout", leave, true)
  document.addEventListener("pointermove", pointer, true)
  document.addEventListener("pointerdown", pointer, true)
  return () => {
    clear()
    window.removeEventListener("blur", clear)
    for (const key of events) window.removeEventListener(key, clear, true)
    document.removeEventListener("pointerout", leave, true)
    document.removeEventListener("pointermove", pointer, true)
    document.removeEventListener("pointerdown", pointer, true)
    layer.remove()
  }
}

export function mountAppearanceEffects(
  cursor: Appearance["cursor"],
  sounds: Appearance["sounds"],
) {
  if (!cursor && !sounds) return
  const disabled = window.matchMedia(
    "(prefers-reduced-motion: reduce), (forced-colors: active)",
  )
  let unmount: (() => void) | undefined
  function sync() {
    unmount?.()
    unmount = undefined
    if (disabled.matches || document.hidden) return
    const pointer = cursor && decorate(cursor)
    const audio = sounds && chime(sounds)
    unmount = () => {
      pointer?.()
      audio?.()
    }
  }
  sync()
  disabled.addEventListener("change", sync)
  document.addEventListener("visibilitychange", sync)
  return () => {
    disabled.removeEventListener("change", sync)
    document.removeEventListener("visibilitychange", sync)
    unmount?.()
  }
}
