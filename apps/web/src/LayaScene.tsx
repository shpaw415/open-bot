import { type RefObject, useEffect, useRef } from "react"
import type { AmbientBed } from "./setup-ambient"

type Mood = "idle" | "speaking" | "listening" | "thinking" | "success"
const { sin, cos, PI } = Math
const tau = PI * 2

// The anchor participates in layout; the artwork lives on one uninterrupted
// canvas. Ease toward the new anchor even when the next question is taller.
export function LayaScene({
  mood,
  sound,
  central,
  leaving,
  awake,
}: {
  mood: Mood
  sound: RefObject<AmbientBed | null>
  central: boolean
  leaving: boolean
  awake: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const state = useRef({ mood, leaving, awake })
  state.current = { mood, leaving, awake }
  useEffect(() => {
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
      spin = 0,
      dawn = 0
    let impulse = -5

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

    const orb = (t: number, m: Mood) => {
      c.save()
      c.scale(scale, scale)
      bloom(c, 0, 0, 159, "119,58,212", 0.3 + power * 0.3)
      bloom(c, -35, -8, 90, "222,101,173", 0.19)
      const glass = c.createRadialGradient(5, -18, 5, 0, 0, 72)
      glass.addColorStop(0, "#1c112f")
      glass.addColorStop(0.56, "#100924")
      glass.addColorStop(0.84, "#241044")
      glass.addColorStop(1, "#572b7080")
      c.beginPath()
      c.arc(0, 0, 71, 0, tau)
      c.fillStyle = glass
      c.fill()
      c.globalCompositeOperation = "lighter"
      const ink = c.createLinearGradient(-72, -52, 62, 54)
      const hues =
        m === "listening"
          ? ["#71f6db", "#69e5fa", "#a987ff", "#86e6fb", "#84efff"]
          : ["#ff9994", "#ffabd9", "#a987ff", "#778aff", "#84efff"]
      hues.forEach((s, i) => {
        ink.addColorStop(i / 4, s)
      })
      c.strokeStyle = ink
      for (let j = 0; j < 72; j++) {
        const f = j / 71
        c.lineWidth = 0.75
        c.globalAlpha =
          0.026 + 0.085 * cos(PI * f * 2) ** 12 + (j % 24 === 0 ? 0.15 : 0)
        c.beginPath()
        for (let i = 0; i <= 128; i++) {
          const a = (i * tau) / 128
          const d =
            sin(a * 3 + f * 3.6 + spin * 0.54) * (8 + power * 5) +
            cos(a * 2 - f * 5 - spin * 0.43) * 5 +
            sin(a * 5 + spin * 0.39 + f * 3) * 2
          const r = 63 + d + 5 * cos(f * tau + a + t * 0.23)
          c.lineTo(r * cos(a), r * sin(a))
        }
        c.closePath()
        c.stroke()
      }
      c.globalAlpha = 1
      bloom(c, -56, -28, 32, "248,137,162", 0.42)
      bloom(c, 42, 43, 33, "90,146,255", 0.42)
      for (let j = 0; j < 32; j++) {
        const u = j / 31
        c.lineWidth = 0.74
        c.globalAlpha = j === 0 ? 0.69 : 0.045 + 0.018 * cos(t + u * 6)
        c.beginPath()
        for (let i = 0; i <= 90; i++) {
          const x = i / 45 - 1
          const dy =
            (1 - x * x) *
            ((11 + power * 24) * sin(x * 4.6 + spin * 0.9 + u * 3.4) +
              4 * cos(x * 7.2 - t + u * 5))
          c.lineTo(x * 64, dy - 3 * x)
        }
        c.stroke()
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
      const center = leaving ? height - 70 : box.top + box.height / 2
      y += (center - y) * blend
      dawn += (Number(awake) - dawn) * blend
      power +=
        ((motion ? (sound.current?.energy() ?? 0) : 0) - power) *
        Math.min(1, dt * 14)
      const size = leaving
        ? 0.19
        : (box.height / 170) *
          (0.84 + 0.16 * dawn + power * 0.14 + 0.024 * sin(t * 1.25))
      scale += (size - scale) * blend
      spin = motion
        ? spin + dt * (mood === "thinking" ? 3.6 : 1 + power * 2)
        : t
      last = now
      c.clearRect(0, 0, width, height)
      c.save()
      c.translate(width / 2, y)
      ribbons(-1, t)
      ribbons(1, t)
      const pulse = t - impulse
      if (motion && pulse >= 0 && pulse < 1.2) {
        c.strokeStyle = `rgba(235,196,255,${0.38 * (1 - pulse / 1.2) ** 2})`
        c.beginPath()
        c.arc(0, 0, scale * 69 + pulse * 185, 0, tau)
        c.stroke()
      }
      for (const [x, sy, r, a] of stars) {
        const orbit = a + t * 0.09
        const radius = scale * (74 + 19 * sin(a * 32 + t * 0.35))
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
      orb(t, mood)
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
  }, [sound])
  return (
    <>
      <canvas ref={canvas} className="laya-silk" />
      <div
        ref={anchor}
        className={central ? "laya-anchor central" : "laya-anchor"}
        aria-hidden="true"
      />
    </>
  )
}
