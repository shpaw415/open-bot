import { useDashboardText } from "./dashboard-language"
import { useEffect, useRef } from "react"
import { motionBudget } from "./orb-motion"

export type OrbState = "idle" | "thinking" | "working"
type OrbMotion = {
  speed: number
  ripple: number
  pulse: number
  label: string
  sub: string
}
export type AgentOrbProps = {
  state: OrbState
  /** Whole animation area, including halo and orbit, in CSS pixels. */
  size?: number
  className?: string
}

/** Local canvas only. No network requests, dependencies or global styles. */
export default function AgentOrb({
  state,
  size = 112,
  className,
}: AgentOrbProps) {
  const { tr } = useDashboardText()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stateRef = useRef<OrbState>(state)
  const redrawRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    stateRef.current = state
    redrawRef.current?.()
  }, [state])

  useEffect(() => {
    const element = canvasRef.current
    if (!element) return
    const canvas: HTMLCanvasElement = element
    const context = canvas.getContext("2d")
    if (!context) return
    const ctx: CanvasRenderingContext2D = context
    const states: Record<OrbState, OrbMotion> = {
      idle: {
        speed: 0.17,
        ripple: 0.022,
        pulse: 0.018,
        label: tr("À votre écoute"),
        sub: tr("Prêt pour la suite."),
      },
      thinking: {
        speed: 0.48,
        ripple: 0.095,
        pulse: 0.045,
        label: tr("Je réfléchis"),
        sub: tr("J’explore les possibilités…"),
      },
      working: {
        speed: 0.94,
        ripple: 0.15,
        pulse: 0.025,
        label: tr("Je travaille"),
        sub: tr("Je donne forme à votre demande…"),
      },
    }
    let speed = 0.48,
      ripple = 0.095,
      pulse = 0.045
    let width = 600,
      height = 340,
      time = 0,
      last = 0,
      frame = 0
    // Requested palette: Open-Bot blue #3565d4 and pure white.
    const colors = [
      [53, 101, 212],
      [255, 255, 255],
    ]
    const motion = matchMedia("(prefers-reduced-motion: reduce)")
    const rgba = (c: number[], a: number) =>
      `rgba(${c.map(Math.round).join(",")},${a})`

    // Reuse the sphere and group dots by tint. Dots at the same screen
    // height share a tint, so exact z sorting adds little.
    const points: { x: number; y: number; z: number; a: number }[] = []
    const golden = Math.PI * (3 - Math.sqrt(5))
    const budget = motionBudget()
    const batches = Array.from({ length: 16 * 8 }, (_, index) => {
      const mix = Math.floor(index / 8) / 15
      const tint = colors[0].map((v, i) => v + (colors[1][i] - v) * mix)
      return { fill: rgba(tint, (index % 8 + 0.5) / 9), dots: [] as number[], used: 0 }
    })
    let dotScale = 1
    function resize(force = false) {
      // Size the backing store before transforms. During the login handoff a
      // phone-sized orb scales up without another layout resize.
      width = canvas.clientWidth
      height = canvas.clientHeight
      const side = Math.min(width, height)
      const large = side > 128
      const light = budget.light
      const dpr = Math.min(devicePixelRatio || 1, light ? (large ? 1 : 1.5) : 2)
      const w = Math.round(width * dpr), h = Math.round(height * dpr)
      if (!force && canvas.width === w && canvas.height === h && points.length) return false
      if (canvas.width !== w) canvas.width = w
      if (canvas.height !== h) canvas.height = h
      const limit = large ? (light ? 900 : 2000) : (light ? 1600 : 3200)
      const count = Math.max(260, Math.min(limit, Math.round(side * side * 0.14)))
      dotScale = large
        ? (light ? 2.3 : 1.7)
        : Math.max(0.4, Math.min(light ? 1.75 : 1.35, side / 96))
      if (points.length !== count) {
        points.length = 0
        for (let i = 0; i < count; i++) {
          const y = 1 - (2 * (i + 0.5)) / count
          const radius = Math.sqrt(1 - y * y)
          const a = i * golden
          points.push({ x: Math.cos(a) * radius, y, z: Math.sin(a) * radius, a })
        }
      }
      return true
    }
    function draw() {
      if (!width || !height) return
      // Mobile browsers can discard the 2D state while backgrounded without
      // resizing the canvas. Never rely on a previous frame's pixel scale.
      ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0)
      ctx.clearRect(0, 0, width, height)
      const state = stateRef.current
      const target = states[state]
      if (motion.matches) {
        speed = target.speed
        ripple = target.ripple
        pulse = target.pulse
      }
      speed += (target.speed - speed) * 0.045
      ripple += (target.ripple - ripple) * 0.045
      pulse += (target.pulse - pulse) * 0.045
      const compact = Math.min(width, height) <= 128
      const radius =
        Math.min(Math.min(width, height) * (compact ? 0.37 : 0.32), 106) *
        (1 + Math.sin(time * 1.5) * pulse)
      const cx = width / 2,
        cy = height / 2 - 1
      const halo = ctx.createRadialGradient(
        cx,
        cy,
        radius * 0.45,
        cx,
        cy,
        radius * 1.6,
      )
      halo.addColorStop(0, rgba(colors[0], 0.055))
      halo.addColorStop(0.65, rgba(colors[1], 0.035))
      halo.addColorStop(1, rgba(colors[0], 0))
      ctx.fillStyle = halo
      ctx.fillRect(0, 0, width, height)
      const rotation = time * 0.22,
        tilt = 0.24 + Math.sin(time * 0.23) * 0.17
      const cr = Math.cos(rotation),
        sr = Math.sin(rotation),
        ct = Math.cos(tilt),
        st = Math.sin(tilt)
      for (const p of points) {
        const wave =
          Math.sin(p.x * 5 + time * 1.7) * Math.cos(p.y * 4 - time * 0.9) +
          0.5 * Math.sin(p.z * 7 + time * 1.2)
        const rr = 1 + ripple * wave
        const x = (p.x * cr + p.z * sr) * rr
        const z0 = (-p.x * sr + p.z * cr) * rr
        const y = p.y * ct * rr - z0 * st,
          z = p.y * st * rr + z0 * ct
        const perspective = 3.8 / (3.8 - z)
        const band =
          0.5 + 0.5 * Math.sin(p.y * 9 + p.a * 0.6 - time * 1.9 + wave * 0.7)
        const depth = (z + 1.3) / 2.6
        const mix = 0.5 + 0.5 * Math.sin(y * perspective * 1.8 + time * 0.3)
        const alpha = (compact ? 0.22 : 0.12) + (compact ? 0.7 : 0.62) * depth
        const opacity = alpha * (0.3 + 0.7 * band ** 2)
        const batch = batches[Math.round(mix * 15) * 8 + Math.min(7, Math.floor(opacity * 9))]
        batch.dots[batch.used++] = cx + x * radius * perspective
        batch.dots[batch.used++] = cy + y * radius * perspective
        batch.dots[batch.used++] = (0.38 + 0.68 * depth + 0.32 * band) * dotScale
      }
      for (const batch of batches) {
        if (!batch.used) continue
        const dots = batch.dots
        ctx.fillStyle = batch.fill
        if (!compact) {
          // Individual circles take the browser's fast oval path instead of
          // rasterizing compound paths spanning the entire large sphere.
          for (let i = 0; i < batch.used; i += 3) {
            ctx.beginPath()
            ctx.arc(dots[i], dots[i + 1], dots[i + 2], 0, Math.PI * 2)
            ctx.fill()
          }
        } else {
          ctx.beginPath()
          for (let i = 0; i < batch.used; i += 3) {
            ctx.moveTo(dots[i] + dots[i + 2], dots[i + 1])
            ctx.arc(dots[i], dots[i + 1], dots[i + 2], 0, Math.PI * 2)
          }
          ctx.fill()
        }
        batch.used = 0
      }
      if (compact && Math.min(width, height) < 64) return
      // A subtle orbit carries the same motion beyond the particle surface.
      ctx.save()
      ctx.translate(cx, cy)
      ctx.rotate(-0.38 + Math.sin(time * 0.18) * 0.12)
      ctx.scale(1, 0.34)
      ctx.strokeStyle = rgba(colors[0], state === "idle" ? 0.06 : 0.13)
      ctx.lineWidth = 0.7
      ctx.beginPath()
      ctx.ellipse(0, 0, radius * 1.43, radius * 1.43, 0, 0, Math.PI * 2)
      ctx.stroke()
      if (state !== "idle") {
        const a = -time * 1.5
        ctx.strokeStyle = rgba(colors[1], 0.65)
        ctx.lineWidth = 1.8
        ctx.beginPath()
        ctx.ellipse(0, 0, radius * 1.43, radius * 1.43, 0, a, a + 0.28)
        ctx.stroke()
      }
      ctx.restore()
    }

    let raf = 0,
      visible = true,
      disposed = false
    function stop() {
      cancelAnimationFrame(raf)
      raf = 0
      last = 0
    }
    function tick(now: number) {
      raf = 0
      if (disposed || document.hidden || !visible) return
      const dt = last ? Math.min((now - last) / 1000, 0.05) : 0
      last = now
      time += dt * speed * 2
      if (now - frame >= 32) {
        if (Math.min(width, height) > 128 && budget.adapt(now - frame)) resize(true)
        draw()
        frame = now
      }
      if (!motion.matches) raf = requestAnimationFrame(tick)
    }
    function resume() {
      stop()
      if (disposed || document.hidden || !visible) return
      resize()
      draw()
      frame = performance.now()
      if (!motion.matches) raf = requestAnimationFrame(tick)
    }
    const observer = new ResizeObserver(() => {
      if (resize()) resume()
    })
    observer.observe(canvas)
    const intersection = new IntersectionObserver((entries) => {
      const next = entries.some((entry) => entry.isIntersecting)
      if (next === visible) return
      visible = next
      resume()
    })
    intersection.observe(canvas)
    canvas.addEventListener("contextrestored", resume)
    document.addEventListener("visibilitychange", resume)
    window.addEventListener("pageshow", resume)
    motion.addEventListener("change", resume)
    redrawRef.current = () => {
      if (motion.matches) draw()
    }
    resume()
    return () => {
      disposed = true
      stop()
      observer.disconnect()
      intersection.disconnect()
      canvas.removeEventListener("contextrestored", resume)
      document.removeEventListener("visibilitychange", resume)
      window.removeEventListener("pageshow", resume)
      motion.removeEventListener("change", resume)
      redrawRef.current = null
    }
  }, [])

  return (
    <canvas
      ref={canvasRef}
      className={className}
      /* Decorative animation: the sibling status text (role="status") is
         the single accessible announcement — labeling the canvas too made
         screen readers say the same state twice. A bare canvas carries no
         implicit role, so nothing is announced from this element. */
      style={{
        display: "block",
        width: size,
        height: size,
        maxWidth: "100%",
        flexShrink: 0,
      }}
    />
  )
}
