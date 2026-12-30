import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import { type draftInventory, InventoryPicker } from "./InventoryPicker"
import TextField from "./TextField"
import type { VikingEmbedSpec } from "./viking-embed-catalog"

const dimensions = new Map<string, Record<string, number>>([
  ["cloudflare-workers-ai", {
    "@cf/qwen/qwen3-embedding-0.6b": 1024,
    "@cf/baai/bge-m3": 1024,
    "@cf/baai/bge-small-en-v1.5": 384,
    "@cf/baai/bge-base-en-v1.5": 768,
    "@cf/baai/bge-large-en-v1.5": 1024,
    "@cf/google/embeddinggemma-2": 768,
  }],
  ["openai", { "text-embedding-3-small": 1536, "text-embedding-3-large": 3072, "text-embedding-ada-002": 1536 }],
  ["gemini", { "gemini-embedding-001": 3072, "gemini-embedding-2": 3072, "text-embedding-004": 768 }],
  ["jina", { "jina-embeddings-v3": 1024, "jina-embeddings-v4": 2048, "jina-clip-v2": 1024 }],
  ["cohere", { "embed-english-v3.0": 1024, "embed-multilingual-v3.0": 1024 }],
  ["ollama", { "nomic-embed-text": 768, "qwen3-embedding:4b": 2560 }],
  ["local", { "bge-small-zh-v1.5-f16": 512 }],
])

export function customVlmOptions(provider: string) {
  const ids = provider === "cloudflare-workers-ai"
    ? ["@cf/mistralai/mistral-small-3.1-24b-instruct", "@cf/google/gemma-4-26b-a4b-it"]
    : provider === "openai" ? ["gpt-4o-mini", "gpt-4.1-mini"] : []
  return ids.map(id => ({ id, label: id === "@cf/mistralai/mistral-small-3.1-24b-instruct"
    ? "Mistral Small 3.1" : id === "@cf/google/gemma-4-26b-a4b-it" ? "Gemma 4 26B" : id }))
}

type Saved = { embedProvider?: string; embedModel?: string; embedDimension?: string | number }

export function savedDimension(provider: string, saved: Saved) {
  const model = saved.embedModel?.trim()
  if (saved.embedDimension) return String(saved.embedDimension)
  if (!model) return ""
  const hint = dimensions.get(provider)?.[model]
  return Number.isSafeInteger(hint) ? String(hint) : ""
}

export function VikingEmbeddingFields({ spec, inventory, initial, model, dimension, disabled, onModel, onDimension }: {
  spec?: VikingEmbedSpec
  inventory: ReturnType<typeof draftInventory>
  initial: Saved
  model: string
  dimension: string
  disabled?: boolean
  onModel: (id: string) => void
  onDimension: (value: string) => void
}) {
  const { tr } = useDashboardText()
  const provider = spec?.id ?? ""
  const known = dimensions.get(provider)
  const examples = new Set(spec?.exampleModels)
  function hint(id: string) {
    const live = inventory.models.find(m => m.id === id)?.dimensions
    if (live && Number.isSafeInteger(live) && live > 0) return String(live)
    const fallback = known?.[id]
    return Number.isSafeInteger(fallback) ? String(fallback) : ""
  }
  const current = model.trim()
  const suggested = hint(current)
  const savedModel = initial.embedModel?.trim()
  const sameProvider = initial.embedProvider === provider
  const changed = savedModel && (!sameProvider || current !== savedModel ||
    Number(dimension) !== Number(savedDimension(provider, initial)))
  return <>
    <InventoryPicker inventory={inventory} label={tr("Embed model")} allowCustom disabled={disabled}
      options={[...examples].map(id => {
        const name = id.replace(/^@cf\/[^/]+\//, "")
        const size = hint(id)
        return { id, label: size ? `${name} · ${size}` : name }
      })} value={model}
      onChange={value => {
        onModel(value)
        const id = value.trim()
        if (id === current) return
        onDimension(sameProvider && id === savedModel && initial.embedDimension
          ? String(initial.embedDimension) : hint(id))
      }} />
    <TextField label={tr("Embed dimension")} type="number" value={dimension} disabled={disabled}
      onChange={event => onDimension(event.currentTarget.value)} />
    {current && <small role="status">{suggested
      ? tr("Suggested dimension: {0}. Only override if the model returns a different vector size.", suggested)
      : tr("Enter the output dimension from your model’s documentation.")}</small>}
    {!disabled && changed && <Alert severity="warning">
      {tr("Changing the embedding provider, model or dimension may require a memory index rebuild after saving, even at the same dimension. Rebuilding re-embeds existing content and may incur provider charges.")}
    </Alert>}
  </>
}
