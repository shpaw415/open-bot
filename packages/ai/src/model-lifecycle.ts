// Published retirements survive a missing row, a cold cache and provider outages.
// https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/
const retired = new Set(
  [
    "deepseek-ai/deepseek-r1-distill-qwen-32b",
    "nvidia/nemotron-3-120b-a12b",
    "deepseek-ai/deepseek-v4-pro-0813",
    "deepseek-ai/deepseek-v4-flash-0731",
    "qwen/qwq-32b",
    "qwen/qwen3-30b-a3b-fp8",
    "moonshotai/kimi-k2.6",
    "moonshotai/kimi-k2.7-code",
    "zai-org/glm-5.2",
    "zai-org/glm-5.3-flash",
    "meta-llama/llama-2-7b-chat-hf-lora",
    "google/gemma-2b-it-lora",
    "google/gemma-7b-it-lora",
    "meta/llama-3.1-8b-instruct-fp8",
    "meta/llama-3.2-1b-instruct",
    "meta/llama-3.2-3b-instruct",
    "myshell-ai/melotts",
    "stabilityai/stable-diffusion-xl-base-1.0",
    "runwayml/stable-diffusion-v1-5-inpainting",
    "bytedance/stable-diffusion-xl-lightning",
    "lykon/dreamshaper-8-lcm",
    "openai/whisper-tiny-en",
    "llava-hf/llava-1.5-7b-hf",
    "google/embeddinggemma-300m",
    "openai/whisper",
  ].map((id) => "@cf/" + id),
)

export const retiredModel = (id: string) => retired.has(id)

export function retiredChatModel(provider?: string | null, id?: string | null) {
  return provider === "cloudflare-workers-ai" && !!id && retiredModel(id)
}
