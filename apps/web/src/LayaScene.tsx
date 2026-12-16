import { type RefObject, useLayoutEffect, useRef } from "react"
import AgentOrb from "./AgentOrb"
import { motionBudget } from "./orb-motion"
import type { AmbientBed } from "./setup-ambient"

type Mood = "idle" | "speaking" | "listening" | "thinking" | "success"
const { sin, cos, PI } = Math
const tau = PI * 2

// Move the login canvas and the ribbon origin together. Standalone wizard
// mounts (e.g. a second pane) supply their own copy of the same AgentOrb.
export function LayaScene({
  traveler,
  landingSize = 0,
  mood,
  sound,
  central,
  leaving,
  awake,
}: {
  traveler?: RefObject<HTMLDivElement | null>
  landingSize?: number
  mood: Mood
  sound: RefObject<AmbientBed | null>
  central: boolean
  leaving: boolean
  awake: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const local = useRef<HTMLDivElement>(null)
  const orb = traveler ?? local
  const state = useRef({ mood, leaving, awake })
  state.current = { mood, leaving, awake }
  useLayoutEffect(() => {
    const element = canvas.current
    const slot = anchor.current
    const c = element?.getContext("2d")
    if (!element || !slot || !c) return
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
    const budget = motionBudget()
    const stars = Array.from({ length: budget.light ? 90 : 180 }, () => [
      Math.random(),
      Math.random(),
      Math.random(),
      tau * Math.random(),
    ])
    let frame = 0,
      last = 0,
      width = 0,
      height = 0,
      y = 0,
      scale = 0,
      power = 0,
      dawn = 0
    let impulse = -5
    const start = performance.now()

    function bloom(
      ctx: CanvasRenderingContext2D,
      x: number,
      cy: number,
      r: number,
      color: string,
      a: number,
    ) {
      const g = ctx.createRadialGradient(x, cy, 0, x, cy, r)
      g.addColorStop(0, `rgba(${color},${a})`)
      g.addColorStop(0.4, `rgba(${color},${a * 0.34})`)
      g.addColorStop(1, `rgba(${color},0)`)
      ctx.fillStyle = g
      ctx.fillRect(x - r, cy - r, 2 * r, 2 * r)
    }

    const ribbons = (side: number, t: number) => {
      c.save()
      c.scale(side, 1)
      const l = width * 0.52
      if (budget.light) {
        c.strokeStyle = c.fillStyle = side < 0 ? "#dab4ec" : "#b9aaef"
      } else {
        const shade = c.createLinearGradient(0, 0, l, 0)
        shade.addColorStop(0, "#baaaff")
        shade.addColorStop(0.56, side < 0 ? "#efbadf" : "#b9aaef")
        shade.addColorStop(1, "#866899")
        c.strokeStyle = c.fillStyle = shade
      }
      c.lineWidth = 0.9
      const phase = t * 0.32
      for (let i = 0; i < 4; i++) {
        const k = i * 1.47 + side * 0.7
        const wave = sin(k + phase)
        const origin = 7 * wave
        const a = -(31 + power * 20) * wave
        const b = 93 * cos(k + phase * 0.75)
        const end = -side * 45 + 58 * sin(k + phase * 0.8)
        const spread = 32 + 27 * cos(k + 0.5 + phase)
        const alpha = (1 - i * 0.12) * (0.55 + 0.45 * dawn)
        // A bright edge and nested washes follow the same curves as the
        // original 32 strands, without stroking the entire width 32 times.
        for (const q of [1, 0.24, 0]) {
          c.beginPath()
          c.moveTo(0, origin)
          c.bezierCurveTo(l * 0.35, a, l * 0.5, b, l * 1.04, end)
          if (q === 0) {
            c.globalAlpha = 0.27 * alpha
            c.stroke()
          } else {
            c.globalAlpha = (q === 1 ? 0.018 : 0.045) * alpha
            c.lineTo(l * 1.04, end + q * spread)
            c.bezierCurveTo(l * 0.5, b + q * 18, l * 0.35, a + q * 31, 0, origin)
            c.fill()
          }
        }
      }
      c.restore()
    }

    const sizeCanvas = () => {
      // Keep the soft background within a pixel budget even on HiDPI screens.
      const ratio = Math.min(
        budget.light ? 1 : 1.5,
        window.devicePixelRatio || 1,
        Math.sqrt((budget.light ? 640_000 : 1_600_000) / (width * height)),
      )
      const w = Math.round(width * ratio), h = Math.round(height * ratio)
      if (element.width !== w) element.width = w
      if (element.height !== h) element.height = h
    }

    const draw = (now: number) => {
      if (document.hidden || !width || !height) return
      const motion = !reduced.matches
      if (motion) frame = requestAnimationFrame(draw)
      if (motion && last && now - last < 32) return
      if (motion && last && budget.adapt(now - last)) {
        stars.length = 90
        sizeCanvas()
      }
      const t = motion ? now / 1000 : 1.8
      const dt = Math.max(0, Math.min(0.1, (now - last) / 1000))
      const blend = motion && last ? 1 - Math.exp(-dt * 6) : 1
      const { mood, leaving, awake } = state.current
      const box = slot.getBoundingClientRect()
      const landing = motion && landingSize > 0 && now - start < 180
      const center = landing ? height / 2 : leaving ? height - 70 : box.top + box.height / 2
      y += (center - y) * blend
      dawn += (Number(awake) - dawn) * blend
      power +=
        ((motion ? (sound.current?.energy() ?? 0) : 0) - power) *
        Math.min(1, dt * 14)
      const size = landing ? landingSize / 320 : leaving ? 0.14 :
        (box.height / 320) * (1.14 + power * 0.18)
      scale += (size - scale) * blend
      if (orb.current) {
        orb.current.style.transform = `translate(-50%, -50%) translateY(${y}px) scale(${scale})`
        orb.current.style.opacity = String(Math.min(1, Math.max(0, (y - 42) / 55)))
      }
      last = now
      c.setTransform(element.width / width, 0, 0, element.height / height, 0, 0)
      c.clearRect(0, 0, width, height)
      c.save()
      c.translate(width / 2, y)
      ribbons(-1, t)
      ribbons(1, t)
      bloom(c, 0, 0, 207 * scale, mood === "listening" ? "53,178,198" : "63,108,226", 0.25 + power * 0.34)
      const pulse = t - impulse
      if (motion && pulse >= 0 && pulse < 1.2) {
        c.strokeStyle = `rgba(235,196,255,${0.38 * (1 - pulse / 1.2) ** 2})`
        c.beginPath()
        c.arc(0, 0, scale * 108 + pulse * 185, 0, tau)
        c.stroke()
      }
      for (const [x, sy, r, a] of stars) {
        const orbit = a + t * 0.09
        const radius = scale * (122 + 24 * sin(a * 32 + t * 0.35))
        const pull = r < 0.3 ? dawn : 0
        const px =
          ((x - 0.5) * width + 9 * cos(t * 0.16 + a)) * (1 - pull) +
          cos(orbit) * radius * pull
        const py =
          ((sy - 0.5) * Math.min(620, height) + 14 * sin(a + t * 0.18)) *
            (1 - pull) +
          sin(orbit) * radius * pull
        const lum = (0.48 + 0.36 * sin(t * 0.48 + a)) * (pull || r)
        c.globalAlpha = lum
        if (r > 0.85) bloom(c, px, py, 7, "255,191,223", 0.35)
        c.fillStyle = "#ffdef5"
        c.beginPath()
        c.arc(px, py, r * r * 1.1 + 0.35, 0, tau)
        c.fill()
      }
      c.restore()
    }
    const resize = () => {
      cancelAnimationFrame(frame)
      if (document.hidden) return
      const previousWidth = width, previousHeight = height
      width = element.clientWidth
      height = element.clientHeight
      if (!width || !height) return
      if (width !== previousWidth || height !== previousHeight) last = 0
      if (!last) sizeCanvas()
      draw(performance.now())
    }
    const resume = () => {
      // Snap both layers to the current slot before restarting interpolation.
      last = 0
      resize()
    }
    const pulse = () => {
      impulse = performance.now() / 1000
    }
    const redraw = () => {
      if (reduced.matches) resize()
    }
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    observer.observe(slot)
    if (slot.parentElement) observer.observe(slot.parentElement)
    resize()
    const stage = slot.closest(".laya-stage")
    stage?.addEventListener("click", pulse)
    stage?.addEventListener("scroll", redraw, true)
    document.addEventListener("visibilitychange", resume)
    window.addEventListener("pageshow", resume)
    element.addEventListener("contextrestored", resume)
    reduced.addEventListener("change", resume)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      stage?.removeEventListener("click", pulse)
      stage?.removeEventListener("scroll", redraw, true)
      document.removeEventListener("visibilitychange", resume)
      window.removeEventListener("pageshow", resume)
      element.removeEventListener("contextrestored", resume)
      reduced.removeEventListener("change", resume)
    }
  }, [sound, orb, landingSize])
  return (
    <>
      <canvas ref={canvas} className="laya-silk" />
      {!traveler && (
        <div ref={local} className="laya-traveler" aria-hidden="true">
          <AgentOrb state={mood === "thinking" ? "thinking" : "working"} size={320} />
        </div>
      )}
      <div
        ref={anchor}
        className={central ? "laya-anchor central" : "laya-anchor"}
        aria-hidden="true"
      />
    </>
  )
}
