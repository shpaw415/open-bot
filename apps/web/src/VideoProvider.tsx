import { useDashboardText } from "./dashboard-language"
import { VideoIcon } from "./icons"
import { MediaProviderForm } from "./MediaProviderForm"

export function VideoProvider({ readOnly = false }: { readOnly?: boolean }) {
  const { tr } = useDashboardText()
  return (
    <MediaProviderForm
      kind="video"
      icon={<VideoIcon />}
      title={tr("Video generation")}
      description={tr("Provider used by the desktop agent when it generates videos. Pick a provider — only the fields and models it takes are shown. Switching providers keeps the saved key only while the provider stays the same.")}
      saveLabel={tr("Save video provider")}
      noun={tr.base === "fr" ? "vidéo" : "video"}
      savedApplied={tr("Saved. The desktop agent can generate videos now.")}
      readOnly={readOnly}
    />
  )
}
