import { OpenVikingPlugin } from "@openviking/opencode-plugin"

// The last 1.x plugin declares recallQueryFilters but never applies them.
// Skip only the context hook, preserving event capture and tool registration.
const internal = /^(?:\[(?:late wake|stale snapshot)\][^\n]*\n){0,2}\[(council:|teammate\]|teammate update from )/

export default async function desktopViking(input) {
  const hooks = await OpenVikingPlugin(input)
  const chat = hooks["chat.message"]
  if (!chat) return hooks
  return {
    ...hooks,
    // Apply the budget at registration, independent of plugin load order.
    config: async (config) => {
      await hooks.config?.(config)
      const server = config.mcp?.openviking
      if (!server?.command?.[1]?.endsWith("/servers/mcp-proxy.mjs")) return
      server.environment ??= {}
      const prior = Number(server.environment.OPENVIKING_TIMEOUT_MS)
      const timeout = Number.isSafeInteger(prior) && prior > 255000 ? prior : 255000
      server.environment.OPENVIKING_TIMEOUT_MS = String(timeout)
      server.timeout = Math.max(server.timeout ?? 0, timeout + 15000)
    },
    "chat.message": async (request, output) => {
      const first = output?.parts?.find(part => part.type === "text" && !part.synthetic)
      if (typeof first?.text === "string" && internal.test(first.text.trimStart())) return
      return chat(request, output)
    },
  }
}
