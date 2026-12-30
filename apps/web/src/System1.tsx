import { useDashboardText } from "./dashboard-language"
import { NavigationIcon } from "./icons"
import { DesktopProviderForm } from "./MediaProviderForm"

export function System1({ readOnly = false }: { readOnly?: boolean } = {}) {
  const { tr } = useDashboardText()
  return (
    <DesktopProviderForm
      kind="system1"
      readOnly={readOnly}
      icon={<NavigationIcon />}
      title={tr("Desktop navigation")}
      noun="navigation"
      description={tr("System 1 sends page text to this endpoint to decide the next navigation step. Use a trusted Cloudflare or self-hosted endpoint.")}
      saveLabel={tr("Save navigation provider")}
      savedApplied={tr("Saved and applied to your desktop.")}
    />
  )
}
