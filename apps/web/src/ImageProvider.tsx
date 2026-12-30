import { useDashboardText } from "./dashboard-language"
import { ImageIcon } from "./icons"
import { MediaProviderForm } from "./MediaProviderForm"

export function ImageProvider({ readOnly = false }: { readOnly?: boolean }) {
  const { tr } = useDashboardText()
  return (
    <MediaProviderForm
      kind="image"
      icon={<ImageIcon />}
      title={tr("Image generation")}
      description={tr("Provider used by the desktop agent when it generates images. Pick a provider — only the fields and models it takes are shown. Switching providers keeps the saved key only while the provider stays the same.")}
      saveLabel={tr("Save image provider")}
      noun="image"
      savedApplied={tr("Saved. The desktop agent can generate images now.")}
      readOnly={readOnly}
    />
  )
}
