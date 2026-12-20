import { overlayDepth } from "../dialog-a11y"

// Trusted host metadata supplied by the desktop frame coordinator.
// All callbacks must read the current binding, including its document epoch.
export type DesktopPeer = {
  windowId: string
  label: string
  visible?: boolean
  focused?: boolean
  bound?: boolean
  dirty?: boolean
  handle: () => string | undefined
  shown: () => boolean
  active: () => boolean
}

// Pin an operation to the actual document. A WindowProxy survives navigation.
export function sameDocument(
  peer: DesktopPeer | undefined,
  handle: string | undefined,
) {
  return !peer || (!!handle && peer.handle() === handle)
}

// Desktop approvals only operate from a single protected review. If any
// other overlay is present the user can finish it and return to this one.
export function soleReview(button: Element) {
  const dialog = button.closest('[role="dialog"][data-ob-ui-protected="true"]')
  return !!dialog && dialog.isConnected && overlayDepth() === 1
}
