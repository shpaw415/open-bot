// Built only by scripts/verify-mobile-vnc.cjs. All routes terminate in the fixture.
import { StrictMode, useLayoutEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { ScreenCard, ScreenStage } from "../ScreenView"
import { ThemeModeProvider } from "../theme"
import { RemoteInput, type Rfb } from "./bridge"
import { useViewerChoice } from "./choice"
import { ControlRecovery, useMobileControl } from "./control"
import { AttentionViewer, Viewer } from "./Viewer"
import { displayPoint, project, unproject, viewport } from "./viewport"
import "../app.css"

function Fixture() {
  const kind = location.pathname.slice(1)
  const choice = useViewerChoice()
  const offer = kind === "choice"
  const fr = location.search === "?fr"
  const [active, setActive] = useState(kind !== "card")
  const [receipt, setReceipt] = useState("")
  const control = useMobileControl({
    enabled: kind === "card" || kind === "stage" || (offer && choice.enabled),
    account: "fixture",
    sessionId: "ses_test",
    origin: kind === "card" ? "chat" : "desktop",
    stamp: "fixture",
    active,
    fr,
    onReturned: (notify) => setReceipt(notify ? "notified" : "silent"),
  })
  const noop = () => {}
  // Test only. Check edge pixels against the actual X pointer, including
  // the space outside the target browser's content area. Never click there.
  useLayoutEffect(() => {
    if (kind !== "stage" || !control.driving) return
    const probe = (x: number, y: number, scale: number) => {
      const frame = document.querySelector<HTMLIFrameElement>(".ob-mvnc iframe")
      const win = frame?.contentWindow as
        | (Window & { UI?: { rfb?: Rfb } })
        | null
      const rfb = win?.UI?.rfb
      const canvas = rfb?._canvas
      const area = document
        .querySelector(".ob-mvnc-surface")
        ?.getBoundingClientRect()
      if (!area || !rfb || !canvas || !control.canSend())
        throw Error("Missing active test screen")
      const view = viewport(area, canvas, scale, { x, y })
      const at = project(view, { x: x + 0.5, y: y + 0.5 })
      const point = displayPoint(
        unproject(view, at),
        canvas,
        canvas.getBoundingClientRect(),
      )
      return new RemoteInput(rfb, control.canSend).pointer(point, 0)
    }
    Object.assign(window, { probe })
    return () => {
      Reflect.deleteProperty(window, "probe")
    }
  }, [kind, control.driving, control.canSend])
  const path = "desktop/view/websockify?token=ses_test"
  if (kind === "classic" || (offer && !choice.enabled))
    return (
      <ScreenStage
        title="Classic"
        path={path}
        error=""
        held={false}
        reloadKey={0}
        onToggleControl={noop}
        onTouch={
          offer && choice.available ? () => choice.select(true) : undefined
        }
        onReload={noop}
        controlDisabled={false}
      />
    )
  if (kind === "attention")
    return (
      receipt || (
        <AttentionViewer
          account="fixture"
          sessionId="ses_test"
          title="Test"
          fr={fr}
          done={(v) => setReceipt(v ? "returned" : "cancelled")}
          classic={<span>Classic attention</span>}
        />
      )
    )
  return (
    <>
      <ControlRecovery account="fixture" fr={fr} />
      {!active ? (
        <ScreenCard
          state={control.held ? "held" : "live"}
          touch
          fr={fr}
          error=""
          path={path}
          timeLabel=""
          reloadKey={0}
          takeDisabled={false}
          doneDisabled={false}
          onTakeControl={() => {
            setActive(true)
            control.take()
          }}
          onDone={noop}
          onReleaseSilent={() => void control.release(false)}
          onLater={noop}
          onResume={noop}
          onOpenStage={() => setActive(true)}
          onCloseStage={noop}
          onRetry={noop}
          onStartDesktop={noop}
        />
      ) : (
        <Viewer
          title="Test"
          control={control}
          fr={fr}
          notify={kind === "card"}
          classic={offer ? () => choice.select(false) : undefined}
          onTeach={(demo) => setReceipt(`steps-${demo.frames.length}`)}
          onClose={kind === "card" ? () => setActive(false) : undefined}
        />
      )}
      <output hidden data-receipt>
        {receipt}
      </output>
    </>
  )
}
const root = document.getElementById("root")
if (!root) throw new Error("Missing viewer mount")
createRoot(root).render(
  <StrictMode>
    <ThemeModeProvider>
      <Fixture />
    </ThemeModeProvider>
  </StrictMode>,
)
