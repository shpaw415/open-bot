import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { chatThreadPath } from "../routes"
import {
  type ControlOptions,
  ControlRegistry,
  ScreenControl,
} from "./control-store"

export type { ControlOptions, ControlOrigin } from "./control-store"

const registries = new Map<string, ControlRegistry>()
function registryFor(account: string) {
  let registry = registries.get(account)
  if (!registry) {
    registry = new ControlRegistry()
    registries.set(account, registry)
  }
  return registry
}

export type MobileControl = ReturnType<typeof useMobileControl>

/**
 * A stale callback holds the old controller and cannot operate on the next
 * conversation. Account and thread changes swap it before the next paint.
 */
export function useMobileControl(options: ControlOptions) {
  const { account, sessionId } = options
  const enabled = !!(options.enabled && account && sessionId)
  const registry = registryFor(account)
  // biome-ignore lint/correctness/useExhaustiveDependencies: keep a single controller per target. Update all presentation and callback options in the layout effect.
  const control = useMemo(
    () => new ScreenControl(registry, options),
    [registry, sessionId, enabled],
  )
  const previous = useRef<ScreenControl | null>(null)
  const state = useSyncExternalStore(
    control.subscribe,
    control.snapshot,
    control.snapshot,
  )

  useLayoutEffect(() => {
    const old = previous.current
    if (
      old &&
      old !== control &&
      old.registry === registry &&
      old.snapshot().origin === "desktop"
    )
      old.leaveDesktop()
    previous.current = control
    if (!enabled) return
    control.mount()
    const hide = () => {
      if (document.hidden) control.suspend()
    }
    document.addEventListener("visibilitychange", hide)
    window.addEventListener("pagehide", control.suspend)
    window.addEventListener("blur", control.suspend)
    return () => {
      document.removeEventListener("visibilitychange", hide)
      window.removeEventListener("pagehide", control.suspend)
      window.removeEventListener("blur", control.suspend)
      control.unmount()
    }
  }, [control, enabled, registry])
  useLayoutEffect(() => {
    control.update(options)
  })

  return {
    ...state,
    activate: control.activate,
    canSend: control.canSend,
    onLock: control.onLock,
    take: control.take,
    resume: control.resume,
    close: control.close,
    release: control.release,
    refresh: control.refresh,
    profileChanged: control.profileChanged,
    suspend: control.suspend,
  }
}

/** Pending handbacks stay discoverable after the originating viewer closes. */
export function ControlRecovery({
  account,
  fr,
}: {
  account: string
  fr: boolean
}) {
  const registry = registryFor(account)
  const notices = useSyncExternalStore(
    registry.subscribe,
    registry.snapshot,
    registry.snapshot,
  )
  useLayoutEffect(() => {
    registry.current = true
    return () => {
      registry.current = false
      registry.owner?.suspend()
    }
  }, [registry])
  if (!notices.length) return null
  return (
    <aside
      role="alert"
      data-ob-ui-protected="true"
      style={{
        position: "fixed",
        bottom: "max(12px,env(safe-area-inset-bottom))",
        right: 12,
        left: 12,
        margin: "auto",
        zIndex: 2500,
        padding: 12,
        color: "var(--ob-text)",
        background: "var(--ob-elevated)",
        border: "1px solid var(--ob-border)",
        borderRadius: 12,
        maxWidth: 460,
        maxHeight: "40dvh",
        overflow: "auto",
      }}
    >
      {notices.map((item) => (
        <div key={item.root}>
          {item.result === "held"
            ? fr
              ? "Écran encore sous contrôle. Un autre appareil peut l’utiliser."
              : "Control is still held. Another device may be using it."
            : item.result === "free"
              ? fr
                ? "Écran apparemment libre. Retour non confirmé."
                : "Screen appears free. Return unconfirmed."
              : fr
                ? "Contrôle de l’écran à vérifier."
                : "Screen control needs checking."}{" "}
          <a href={chatThreadPath(item.sessionId)}>
            {fr ? "Conversation" : "Thread"} · {item.sessionId.slice(-6)}
          </a>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button
              type="button"
              style={{ minHeight: 44 }}
              disabled={item.result === "checking"}
              onClick={() => void registry.recover(item, "check")}
            >
              {fr ? "Vérifier" : "Check again"}
            </button>
            {item.result === "held" && (
              <button
                type="button"
                style={{ minHeight: 44 }}
                onClick={() => {
                  if (
                    window.confirm(
                      fr
                        ? "Rendre la main, même si un autre appareil utilise cet écran ?"
                        : "Return control even if another device is using this screen?",
                    )
                  )
                    void registry.recover(item, "return")
                }}
              >
                {fr ? "Rendre la main" : "Return control"}
              </button>
            )}
            {item.result === "free" && (
              <button
                type="button"
                style={{ minHeight: 44 }}
                onClick={() => void registry.recover(item, "dismiss")}
              >
                {fr ? "Fermer" : "Dismiss"}
              </button>
            )}
          </div>
        </div>
      ))}
    </aside>
  )
}
