import { isConfiguredToken } from "./auth"
export type ServiceRecord = Record<string, string | number | boolean>
export interface PluginServices {
  call(
    binding: string,
    method: string,
    input: ServiceRecord,
  ): Promise<ServiceRecord>
}

export function serviceClient(
  control: string | undefined,
  token: string,
  signal: AbortSignal,
  send: typeof fetch = fetch,
): PluginServices {
  return {
    async call(binding, method, input) {
      if (!control || !isConfiguredToken(token))
        throw Error("Services require an installed plugin owner route")
      const response = await send(
        new URL("/api/plugins/services/call", control),
        {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            "content-type": "application/json",
            "x-open-bot-page-token": token,
          },
          body: JSON.stringify({ binding, method, input }),
        },
      )
      if (!response.ok)
        throw Error(
          `Service request failed (${response.status}). Check Plugins → Services.`,
        )
      return (await response.json()).output
    },
  }
}
