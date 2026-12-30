import { useDashboardText } from "./dashboard-language"
type Props = {
  provider: string
  model: string
  accountId?: string
  vaulted?: boolean
}

// Preview the initial request, not the job-specific polling URL. The desktop
// chooses the gateway at runtime, so don't assume its default in the browser.
function endpoint({ provider, accountId, model, vaulted }: Props) {
  const account = accountId?.trim() || (vaulted ? "{vault account}" : "{account}")
  const id = model.trim() || "{model}"
  switch (provider) {
    case "cloudflare-workers-ai":
    case "cloudflare-stt":
    case "cloudflare-tts":
      return `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${id}`
    case "xai-gateway":
      return `https://gateway.ai.cloudflare.com/v1/${account}/{desktop gateway}/xai/images/generations`
    case "xai": return "https://api.x.ai/v1/images/generations"
    case "openai": return "https://api.openai.com/v1/images/generations"
    case "google":
      return `https://generativelanguage.googleapis.com/v1beta/models/${id}:${id.startsWith("imagen") ? "predict" : "generateContent"}`
    case "stability": {
      const route = id === "ultra" ? "ultra" : id.startsWith("sd3") ? "sd3" : "core"
      return `https://api.stability.ai/v2beta/stable-image/generate/${route}`
    }
    case "replicate": return `https://api.replicate.com/v1/models/${id}/predictions`
    case "fal": return `https://queue.fal.run/${id}`
    case "meshy": return "https://api.meshy.ai/openapi/v2/text-to-3d"
    case "tripo": return "https://api.tripo3d.ai/v2/openapi/task"
    case "openai-stt": return "https://api.openai.com/v1/audio/transcriptions"
    case "groq-stt": return "https://api.groq.com/openai/v1/audio/transcriptions"
    case "xai-stt": return "https://api.x.ai/v1/stt"
    case "openai-tts": return "https://api.openai.com/v1/audio/speech"
    case "xai-tts": return "https://api.x.ai/v1/tts"
  }
}

export function MediaEndpoint(props: Props) {
  const { tr } = useDashboardText()
  const url = endpoint(props)
  if (!url) return null
  return (
    <small className="ob-endpoint-preview">
      {tr("Automatic endpoint ")}<code>{url}</code>
    </small>
  )
}
