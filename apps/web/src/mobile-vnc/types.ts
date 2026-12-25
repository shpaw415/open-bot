import type { ScreenStageProps } from "../ScreenView"

export type Mode = "inspect" | "pointer" | "scroll"
export type EngineState = {
  status: "connecting" | "ready" | "error"
  mode: Mode
  dragging: boolean
  zoom: number // scale relative to Fit
  writable: boolean
  dragSeconds?: number
  // normalized visible region for overview
  region?: { x: number; y: number; width: number; height: number }
}
export type EngineOptions = {
  frame: HTMLIFrameElement
  surface: HTMLElement
  wrapper: HTMLElement
  cursor: HTMLElement
  canDrive: () => boolean
  onChange: (state: EngineState) => void
  onCommit: () => void
  onManual: () => boolean
  onDisconnect: () => void
}
export type KeyAction =
  | "Backspace"
  | "Enter"
  | "Tab"
  | "Escape"
  | "ArrowLeft"
  | "ArrowRight"
  | "ArrowUp"
  | "ArrowDown"
  | "Ctrl+A"
  | "Ctrl+C"
  | "Ctrl+V"
  | "Ctrl+Alt+Delete"
export type Engine = {
  cancel: () => void
  sync: () => void // call on authorization change
  dispose: () => void
  mode: (mode: Mode) => void
  view: (action: "fit" | "read" | "in" | "out") => void
  nudge: (dx: number, dy: number) => void
  click: (action: "left" | "right" | "double" | "drag" | "drop") => void
  scroll: (direction: -1 | 1) => void // -1 = up
  key: (action: KeyAction) => boolean
  type: (text: string) => "sent" | "invalid" | "interrupted"
  keyboard: (open: boolean) => void // preserve visible anchor
  previewPoint: (x?: number, y?: number) => void
  assistPoint: (x: number, y: number) => void // 0..1000
}
export type MobileProps = ScreenStageProps & {
  driving: boolean
  onLock: (cb: () => void) => () => void
  onActivate?: () => void
  recovery: boolean
  canDrive: () => boolean
  onDisconnect: () => void
  onClassic?: () => void
  onReleaseSilent?: () => void // when provided onToggleControl = notify on held release
  onResume?: () => void
  pending?: boolean
  onRecovery?: () => void
  attention?: boolean
}
