import { useCallback, useState } from "react"

// A saved Classic choice overrides automatic phone detection. Operators can
// still use "offer" for opt-in testing or "off" to disable the viewer.
export const TOUCH_ROLLOUT: "off" | "offer" | "auto" = "auto"
const key = "ob-screen-touch"

export function viewerChoice(
  rollout: "off" | "offer" | "auto",
  coarse: boolean,
  touch: boolean,
  compact: boolean,
  preference: string | null,
) {
  const available = rollout !== "off" && (touch || coarse)
  const automatic =
    preference !== "classic" && preference !== "touch" && coarse && compact
  return {
    available,
    enabled:
      available &&
      (preference === "touch" || (rollout === "auto" && automatic)),
    ask: available && rollout === "offer" && automatic,
  }
}

// Freeze the choice for this host. A keyboard, rotation, or attaching a
// Bluetooth mouse must never replace a live connection or change its owner.
export function useViewerChoice() {
  const [choice, setChoice] = useState(() => {
    const matches = (query: string) =>
      typeof window !== "undefined" && !!window.matchMedia?.(query).matches
    let saved: string | null = null
    try {
      saved = localStorage.getItem(key)
    } catch {}
    return viewerChoice(
      TOUCH_ROLLOUT,
      matches("(pointer: coarse)"),
      matches("(any-pointer: coarse)") ||
        (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0),
      matches("(max-width: 899px), (max-height: 600px)"),
      saved,
    )
  })
  const select = useCallback((enabled: boolean) => {
    try {
      localStorage.setItem(key, enabled ? "touch" : "classic")
    } catch {}
    setChoice((prev) => ({ ...prev, enabled, ask: false }))
  }, [])
  return { ...choice, select }
}
