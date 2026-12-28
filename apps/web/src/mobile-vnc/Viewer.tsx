import { useEffect, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "../AccessibleDialog"
import type { ScreenStageProps } from "../ScreenView"
import { useViewerChoice } from "./choice"
import { useMobileControl } from "./control"
import { MobileScreenStage } from "./MobileScreenStage"

type ViewerProps = Pick<
  ScreenStageProps,
  "title" | "apps" | "chromeProfiles" | "fr" | "onTeach" | "onClose"
> & {
  control: ReturnType<typeof useMobileControl>
  classic?: () => void
  attention?: boolean
  disabled?: boolean
  notify?: boolean
}

export function Viewer({
  control,
  classic,
  attention,
  disabled,
  notify,
  ...props
}: ViewerProps) {
  const [reload, setReload] = useState(0)
  const restored = control.held && control.origin === "restored"
  const uncertain = control.status === "unknown" || restored
  return (
    <MobileScreenStage
      {...props}
      attention={attention}
      path={control.path}
      error={control.error}
      held={control.held}
      driving={control.driving}
      canDrive={control.canSend}
      onDisconnect={control.suspend}
      onLock={control.onLock}
      onActivate={control.activate}
      recovery={uncertain}
      pending={control.busy}
      controlDisabled={control.busy || (!control.held && !!disabled)}
      onResume={control.held && !control.driving ? control.resume : undefined}
      onRecovery={control.refresh}
      onClassic={
        !control.held && !uncertain && !control.busy ? classic : undefined
      }
      onToggleControl={() => {
        if (control.held) {
          if (attention) props.onClose?.()
          else void control.release(!!notify)
        } else control.take()
      }}
      onReleaseSilent={
        notify || restored ? () => void control.release(false) : undefined
      }
      onReload={() => {
        control.suspend()
        setReload((n) => n + 1)
        if (attention && !control.held && !uncertain) control.take()
        else control.refresh()
      }}
      reloadKey={reload}
    />
  )
}

type AttentionProps = {
  account: string
  sessionId: string
  title: string
  fr: boolean
  done: (returned: boolean) => void
}

function TouchAttention({
  account,
  sessionId,
  title,
  fr,
  done,
}: AttentionProps) {
  const control = useMobileControl({
    account,
    sessionId,
    enabled: true,
    fr,
    active: true,
    origin: "attention",
  })
  const closing = useRef(false)
  const take = control.take
  useEffect(() => {
    take()
  }, [take])
  return (
    <Viewer
      control={control}
      title={title}
      fr={fr}
      attention
      onClose={async () => {
        if (closing.current) return
        closing.current = true
        done(await control.close())
      }}
    />
  )
}

export function AttentionViewer(
  props: AttentionProps & { classic: React.ReactNode },
) {
  const choice = useViewerChoice()
  if (!props.account || !choice.available) return props.classic
  if (choice.ask)
    return (
      <AccessibleDialog
        open
        uiProtected
        onClose={() => props.done(false)}
        aria-label={props.title}
      >
        <DialogTitle>{props.title}</DialogTitle>
        <DialogContent>
          {props.fr
            ? "Choisissez comment contrôler cet écran."
            : "Choose how to control this screen."}
        </DialogContent>
        <DialogActions>
          <button
            type="button"
            className="ob-touch-choice"
            onClick={() => choice.select(true)}
          >
            {props.fr ? "Commandes tactiles" : "Touch controls"}
          </button>
          <button
            type="button"
            className="ob-touch-choice"
            onClick={() => choice.select(false)}
          >
            {props.fr ? "Vue classique" : "Classic viewer"}
          </button>
        </DialogActions>
      </AccessibleDialog>
    )
  return choice.enabled ? <TouchAttention {...props} /> : props.classic
}
