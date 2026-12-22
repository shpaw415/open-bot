import Button from "@shpaw415/mui-lite/Button"
import { usePlugins } from "./plugin-ui"
import Stack from "./stack"
import { WorkerPanel } from "./WorkerPanel"

export function WorkersShortcut({
  fr,
  onClick,
}: {
  fr: boolean
  onClick: () => void
}) {
  return (
    <div data-ob-ui-protected="true">
      <Button variant="outlined" onClick={onClick}>
        {fr ? "Gérer les Workers" : "Manage Workers"}
      </Button>
    </div>
  )
}

export function Workers({ fr, onSites }: { fr: boolean; onSites: () => void }) {
  const { identityKey, refresh } = usePlugins()
  return (
    <Stack spacing={2}>
      {identityKey && (
        <WorkerPanel key={identityKey} fr={fr} onInstalled={refresh} />
      )}
      <div data-ob-ui-protected="true">
        <Button onClick={onSites}>
          {fr
            ? "Sites hébergés et pages publiques"
            : "Hosted sites and public pages"}
        </Button>
      </div>
    </Stack>
  )
}
