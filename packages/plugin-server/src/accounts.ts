import { isConfiguredToken } from "./auth"

export type PluginProviderAccount = {
  accountId: string
  label: string
  provider: "openai" | "codex" | "claude-code" | "antigravity"
  active: boolean
  weeklyRemainingPct: number | null
  shortWindowRemainingPct: number | null
  resetAt: number | null
  weeklyResetAt: number | null
  shortWindowResetAt: number | null
  status:
    | "ok"
    | "warning"
    | "critical"
    | "exhausted"
    | "reauth_required"
    | "rate_limited"
    | "error"
    | "unknown"
  observedAt: number | null
  stale: boolean
}

export interface PluginAccounts {
  list(options?: {
    provider?: "openai" | "codex" | "claude-code" | "antigravity"
  }): Promise<{ accounts: PluginProviderAccount[] }>
}

export function accountsClient(
  control: string | undefined,
  token: string,
  signal: AbortSignal,
  send: typeof fetch = fetch,
): PluginAccounts {
  return {
    async list(options?: {
      provider?: "openai" | "codex" | "claude-code" | "antigravity"
    }): Promise<{ accounts: PluginProviderAccount[] }> {
      if (!control || !isConfiguredToken(token)) {
        throw Error(
          "Provider account metadata requires an owner route on an installed plugin",
        )
      }
      const url = new URL("/api/plugins/provider-accounts", control)
      if (options?.provider) {
        url.searchParams.set("provider", options.provider)
      }
      const res = await send(url, {
        method: "GET",
        signal,
        redirect: "error",
        headers: {
          "x-open-bot-page-token": token,
          accept: "application/json",
        },
      })
      if (!res.ok) {
        throw Error(
          `Provider account list failed (${res.status}). Check plugin permissions.`,
        )
      }
      const body = (await res.json()) as {
        accounts?: PluginProviderAccount[]
      }
      return { accounts: Array.isArray(body?.accounts) ? body.accounts : [] }
    },
  }
}
