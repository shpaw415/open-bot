import { useId, useLayoutEffect } from "react"
import AgentOrb, { type AgentOrbProps } from "./AgentOrb"
import { useAppearance } from "./appearance-context"
import { mountAppearanceEffects } from "./appearance-effects"
import "./appearance-stage.css"

type Appearance = ReturnType<typeof useAppearance>

// Project only fields used in the stylesheet. No attribute names, selectors,
// URLs, style declarations or identity data come from the plugin.
export function appearanceAttributes(styles: Partial<Appearance>) {
  const { tokens, chrome, desktop, chat } = styles
  const attributes: Record<string, string> = { "data-ob-skin": "" }
  const values = {
    radius: tokens?.radius,
    density: tokens?.density,
    border: tokens?.borderStyle,
    shadow: tokens?.shadowStyle,
    motion: tokens?.motion,
    font: tokens?.font,
    weight: tokens?.weight,
    spacing: tokens?.spacing,
    surface: chrome?.surface,
    indicator: chrome?.indicator,
    scrollbar: chrome?.scrollbar,
    wallpaper: desktop?.wallpaper,
    dock: desktop?.dock,
    title: desktop?.title,
    bubble: chat?.bubble,
    composer: chat?.composer,
    code: chat?.code,
  }
  for (const [key, value] of Object.entries(values)) {
    if (value) attributes[`data-ob-skin-${key}`] = value
  }
  return attributes
}

export function AppearanceStage() {
  const styles = useAppearance()
  const { tokens, chrome, desktop, chat, cursor, sounds, audioEnabled } = styles
  useLayoutEffect(() => {
    if (!tokens && !chrome && !desktop && !chat) return
    const root = document.documentElement
    const attrs = appearanceAttributes({ tokens, chrome, desktop, chat })
    for (const [key, value] of Object.entries(attrs))
      root.setAttribute(key, value)
    return () => {
      for (const key of Object.keys(attrs)) root.removeAttribute(key)
    }
  }, [tokens, chrome, desktop, chat])
  useLayoutEffect(
    () =>
      mountAppearanceEffects(
        tokens?.motion === "none" ? undefined : cursor,
        audioEnabled ? sounds : undefined,
      ),
    [tokens?.motion, cursor, sounds, audioEnabled],
  )
  return null
}

const colors = {
  a: "var(--ob-accent)",
  p: "var(--ob-accent-btn)",
  s: "var(--ob-surface)",
  t: "var(--ob-text)",
}
function cells(art: string) {
  return Array.from(art, (cell, i) =>
    cell === "." ? null : (
      <rect
        // biome-ignore lint/suspicious/noArrayIndexKey: the index is a fixed pixel coordinate
        key={i}
        x={i % 8}
        y={Math.floor(i / 8)}
        width="1"
        height="1"
        fill={colors[cell as keyof typeof colors]}
      />
    ),
  )
}
const artwork = /^[.apst]{64}$/

export function AppearanceWallpaper({
  desktop,
}: {
  desktop?: Appearance["desktop"]
}) {
  const current = useAppearance()
  const art = (desktop ?? current.desktop)?.art
  const id = useId()
  if (!art || !artwork.test(art)) return null
  return (
    <svg
      aria-hidden="true"
      className="ob-skin-wallpaper"
      width="100%"
      height="100%"
    >
      <defs>
        <pattern
          id={id}
          width="56"
          height="56"
          patternUnits="userSpaceOnUse"
          viewBox="0 0 8 8"
        >
          {cells(art)}
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  )
}

const star = (
  <path d="M16 2 20 12 31 13 22 20 25 30 16 24 7 30 10 20 1 13 12 12Z" />
)
const bot = (
  <g>
    <rect x="2" y="8" width="28" height="20" rx="8" />
    <path d="M16 5V9" stroke="currentColor" strokeWidth="2" />
    <circle cx="16" cy="4" r="2" />
    <path
      d="M11 16v4m10-4v4"
      stroke="var(--ob-surface)"
      strokeWidth="3"
      strokeLinecap="round"
    />
  </g>
)

export function AppearanceMark({
  brand,
  size = 30,
}: {
  brand?: Appearance["brand"]
  size?: number
}) {
  const current = useAppearance()
  const { art, mark } = brand ?? current.brand ?? {}
  const custom = art && artwork.test(art)
  if (!custom && !mark)
    return <img src="/logo-mark.png" alt="" width={size} height={size} />
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox={custom ? "0 0 8 8" : "0 0 32 32"}
      fill="currentColor"
      color="var(--ob-accent)"
    >
      {custom ? (
        cells(art)
      ) : mark === "star" ? (
        star
      ) : mark === "leaf" ? (
        <path d="M4 24C-1 9 13 7 28 2 31 20 23 29 8 26L22 10 5 29 2 27Z" />
      ) : mark === "planet" ? (
        <g>
          <circle cx="16" cy="16" r="11" />
          <ellipse
            cx="16"
            cy="16"
            rx="16"
            ry="4"
            transform="rotate(-28 16 16)"
            fill="none"
            stroke="var(--ob-text)"
            strokeWidth="2"
          />
        </g>
      ) : (
        bot
      )}
    </svg>
  )
}

export function AppearanceBrand() {
  const { brand } = useAppearance()
  return (
    <>
      <AppearanceMark brand={brand} />
      <span className="ob-header-name">open-bot</span>
      {brand?.badge && (
        <bdi className="ob-skin-badge" dir="auto">
          {brand.badge}
        </bdi>
      )}
    </>
  )
}

// Chat only. Setup, credentials, live calls and other uses of AgentOrb
// deliberately keep the original host image and animation.
export function ThinkingIndicator({
  chat,
  ...props
}: AgentOrbProps & { chat?: Appearance["chat"] }) {
  const current = useAppearance()
  const { mascot, thinking } = chat ?? current.chat ?? {}
  const size = props.size ?? 112
  const face = mascot && mascot !== "none"
  if (
    !face &&
    (!thinking || thinking === "orb") &&
    current.tokens?.motion !== "none"
  ) {
    return <AgentOrb {...props} />
  }
  return (
    <svg
      aria-hidden="true"
      className={`ob-skin-thinking ${props.className ?? ""}`}
      data-state={props.state}
      data-static={current.tokens?.motion === "none" || undefined}
      width={size}
      height={size}
      viewBox="-4 -4 40 40"
      fill="currentColor"
    >
      {face && (
        <g className="ob-skin-pulse">
          {mascot === "bot" ? (
            bot
          ) : mascot === "star" ? (
            star
          ) : (
            <g>
              <path d="M3 4 11 9 Q16 8 21 9L29 4 29 18C29 32 3 32 3 18Z" />
              <path
                d="M11 16v2m10-2v2m-6 3 1 1 1-1"
                stroke="var(--ob-surface)"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </g>
          )}
        </g>
      )}
      {thinking === "dots" ? (
        <g
          className="ob-skin-dots"
          transform={face ? "translate(8 25) scale(.5)" : undefined}
        >
          <circle cx="5" cy="16" r="4" />
          <circle cx="16" cy="16" r="4" />
          <circle cx="27" cy="16" r="4" />
        </g>
      ) : !face ? (
        <circle className="ob-skin-pulse" cx="16" cy="16" r="11" />
      ) : null}
    </svg>
  )
}
