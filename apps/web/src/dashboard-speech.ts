import { api } from "./api"

function approval<T>(body: unknown, signal?: AbortSignal) {
  return api<T>("/api/dashboard-actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  })
}

export function reviewDashboardAction(
  binding: {
    pluginId: string
    installId: string
    revision: string
    action: string
  },
  signal: AbortSignal,
) {
  return approval<{ token: string; provider: string; scope: string }>(
    { op: "review", ...binding },
    signal,
  )
}

export async function verifyDashboardSpeech(token: string, signal?: AbortSignal) {
  try {
    return (
      (await approval<{ ok: boolean }>({ op: "verify", token }, signal)).ok === true
    )
  } catch {
    return false
  }
}

export function releaseDashboardApproval(token: string) {
  void approval({ op: "release", token }).catch(() => {})
}
