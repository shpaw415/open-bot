import Button from "@shpaw415/mui-lite/Button"
import type { InstalledPluginInfo } from "./plugin-ui"

export function PluginDependencies({
  plugin,
  fr,
  busy,
  onRollback,
}: {
  plugin: InstalledPluginInfo
  fr: boolean
  busy: boolean
  onRollback?: (id: string, rollback: string) => void
}) {
  const locks = plugin.dependencyLocks ?? []
  const history =
    plugin.managed || plugin.packReleased ? [] : (plugin.recoveryPoints ?? [])
  if (!history.length && !locks.length && !plugin.versionPinned) return null
  const warnings = locks.filter((e) => !e.optional && e.status !== "ok")
  const labels: Record<string, string> = fr
    ? {
        ok: "compatible",
        missing: "absente",
        disabled: "désactivée",
        failed: "échec",
        overridden: "dérogation",
        incompatible: "incompatible",
      }
    : {}
  return (
    <details style={{ marginTop: 6, fontSize: 13, whiteSpace: "normal" }}>
      <summary style={{ cursor: "pointer" }}>
        {fr ? "Dépendances et historique" : "Dependencies and history"}
        {warnings.length > 0 && <strong> ⚠ {warnings.length}</strong>}
      </summary>
      {plugin.versionPinned && (
        <p>
          {fr
            ? "Mise à jour automatique suspendue après restauration."
            : "Automatic updates paused after rollback."}
        </p>
      )}
      {locks.map((e) => (
        <p key={`${e.consumer}/${e.provider}`}>
          <strong>{e.consumer}</strong> → {e.provider} {e.range}{" "}
          {e.optional && (fr ? "(facultative)" : "(optional)")}
          <br />
          {e.version && `v${e.version} · `}
          {labels[e.status] ?? e.status}
        </p>
      ))}
      {history.map((h) => (
        <div key={h.id}>
          <time>{new Date(h.at).toLocaleDateString(fr ? "fr-CA" : "en")}</time>
          <Button
            size="small"
            disabled={busy || !onRollback}
            onClick={() => onRollback?.(plugin.pluginId, h.id)}
          >
            {fr ? "Revoir la restauration vers" : "Review rollback to"} v
            {h.version}
          </Button>
        </div>
      ))}
    </details>
  )
}
