/** Shared relative-time label ("just now", "5m ago", "3h ago", "2d ago"). */
export function formatAgo(ts: number, now = Date.now(), fr = false): string {
  if (!ts) return ""
  const minutes = Math.round((now - ts) / 60_000)
  if (minutes < 1) return fr ? "à l’instant" : "just now"
  if (minutes < 60) return fr ? `il y a ${minutes} min` : `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return fr ? `il y a ${hours} h` : `${hours}h ago`
  const days = Math.round(hours / 24)
  return fr ? `il y a ${days} j` : `${days}d ago`
}

/** Short absolute stamp for panels ("Oct 18, 14:05"). */
export function formatWhen(ts: number | null, locale?: string): string {
  if (!ts) return "—"
  return new Date(ts).toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}
