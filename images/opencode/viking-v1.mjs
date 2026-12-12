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
    "chat.message": async (request, output) => {
      const first = output?.parts?.find(part => part.type === "text" && !part.synthetic)
      if (typeof first?.text === "string" && internal.test(first.text.trimStart())) return
      return chat(request, output)
    },
  }
}
