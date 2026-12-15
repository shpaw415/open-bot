import { type RefObject, useLayoutEffect, useRef } from "react"
import AgentOrb from "./AgentOrb"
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
    const stars = Array.from({ length: 180 }, () => [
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
      const shade = c.createLinearGradient(0, 0, l, 0)
      shade.addColorStop(0, "#baaaff")
      shade.addColorStop(0.56, side < 0 ? "#efbadf" : "#b9aaef")
      shade.addColorStop(1, "#866899")
      c.strokeStyle = shade
      for (let i = 0; i < 4; i++) {
        const k = i * 1.47 + side * 0.7,
          phase = t * 0.32
        for (let j = 0; j < 32; j++) {
          const q = j / 31
          c.globalAlpha =
            (0.01 + 0.05 * Math.exp(-q * 7) + (j === 0 ? 0.21 : 0)) *
            (1 - i * 0.12) *
            (0.55 + 0.45 * dawn)
          c.lineWidth = j === 0 ? 0.8 : 1.7
          c.beginPath()
          c.moveTo(0, 7 * sin(k + phase))
          c.bezierCurveTo(
            l * 0.35,
            -(31 + power * 20) * sin(k + phase) + q * 31,
            l * 0.5,
            93 * cos(k + phase * 0.75) + q * 18,
            l * 1.04,
            -side * 45 +
              58 * sin(k + phase * 0.8) +
              q * (32 + 27 * cos(k + 0.5 + phase)),
          )
          c.stroke()
        }
      }
      c.restore()
    }

    const draw = (now: number) => {
      const motion = !reduced.matches
      const t = motion ? now / 1000 : 1.8
      const dt = Math.min(0.06, (now - last) / 1000)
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
        if (r > 0.85) bloom(c, px, py, 7, "255,191,223", lum * 0.35)
        c.fillStyle = `rgba(255,222,245,${lum})`
        c.beginPath()
        c.arc(px, py, r * r * 1.1 + 0.35, 0, tau)
        c.fill()
      }
      c.restore()
      if (motion && !document.hidden) frame = requestAnimationFrame(draw)
    }
    const resize = () => {
      cancelAnimationFrame(frame)
      width = element.clientWidth
      height = element.clientHeight
      const ratio = Math.min(2, window.devicePixelRatio || 1)
      element.width = width * ratio
      element.height = height * ratio
      c.setTransform(ratio, 0, 0, ratio, 0, 0)
      draw(performance.now())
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
    document.addEventListener("visibilitychange", resize)
    reduced.addEventListener("change", resize)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      stage?.removeEventListener("click", pulse)
      stage?.removeEventListener("scroll", redraw, true)
      document.removeEventListener("visibilitychange", resize)
      reduced.removeEventListener("change", resize)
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
