import { NavigationIcon } from "./icons"
import { DesktopProviderForm } from "./MediaProviderForm"

export function System1({ readOnly = false }: { readOnly?: boolean } = {}) {
  return (
    <DesktopProviderForm
      kind="system1"
      readOnly={readOnly}
      icon={<NavigationIcon />}
      title="Desktop navigation"
      noun="navigation"
      description="System 1 sends page text to this endpoint to decide the next navigation step. Use a trusted Cloudflare or self-hosted endpoint."
      saveLabel="Save navigation provider"
      savedApplied="Saved and applied to your desktop."
    />
  )
}
