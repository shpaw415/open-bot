import type { Translate } from "./translate"

// The control plane sends English display text alongside stable IDs. Translate
// only known built-in metadata, never a credential, plugin field or model ID.
const french: Readonly<Record<string, string>> = {
  "API key": "Clé API",
  "API key (optional)": "Clé API (facultative)",
  "API token": "Jeton API",
  "Account ID": "Identifiant du compte",
  "Cloudflare account ID": "Identifiant du compte Cloudflare",
  "The 32-character ID from the Cloudflare dashboard.":
    "L’identifiant de 32 caractères du tableau de bord Cloudflare.",
  "Gateway ID": "Identifiant de la passerelle",
  "Gateway token": "Jeton de la passerelle",
  "Gateway token (optional)": "Jeton de la passerelle (facultatif)",
  "AI Gateway id (optional)": "Identifiant AI Gateway (facultatif)",
  "cf-aig-authorization token (optional)":
    "Jeton cf-aig-authorization (facultatif)",
  "Custom provider slug": "Identifiant du fournisseur personnalisé",
  "Provider slug": "Identifiant du fournisseur",
  "jev (optional)": "jev (facultatif)",
  "Base URL": "URL de base",
  "Base URL (HTTP or HTTPS URL)": "URL de base (URL HTTP ou HTTPS)",
  Endpoint: "Point d’accès",
  "Endpoint (HTTP or HTTPS URL)": "Point d’accès (URL HTTP ou HTTPS)",
  "http://laya:8010 (optional)": "http://laya:8010 (facultatif)",
  "https://openrouter.ai/api/v1 (optional)":
    "https://openrouter.ai/api/v1 (facultatif)",
  "Custom (OpenAI-compatible)": "Personnalisé (compatible OpenAI)",
  "Custom OpenAI-compatible": "Personnalisé (compatible OpenAI)",
  "Self-hosted Laya": "Laya autohébergé",
  "Self-hosted Clef": "Clef autohébergé",
  "Supported model": "Modèle pris en charge",
  "Supported provider": "Fournisseur pris en charge",
  Model: "Modèle",
  "Embed model": "Modèle de vectorisation",
  "VLM model": "Modèle de vision",
  "OpenCode provider": "Fournisseur OpenCode",
  "Deepgram Aura 2 · English": "Deepgram Aura 2 · Anglais",
  "Deepgram Aura 2 · Spanish": "Deepgram Aura 2 · Espagnol",
  "Clef 2 · Highest accuracy": "Clef 2 · Précision maximale",
  "Clef Flash · Fast": "Clef Flash · Rapide",
  "Cloudflare API token": "Jeton API Cloudflare",
  "Workers AI token": "Jeton Workers AI",
  "Replicate API token": "Jeton API Replicate",
  "Laya API key (optional)": "Clé API Laya (facultative)",
  "Chat models": "Modèles de conversation",
  "OpenViking memory": "Mémoire OpenViking",
  "Image & video · xAI (Cloudflare Gateway)":
    "Image et vidéo · xAI (Cloudflare Gateway)",
  "Image & video · xAI": "Image et vidéo · xAI",
  "Image & video · Replicate": "Image et vidéo · Replicate",
  "Image & video · Google": "Image et vidéo · Google",
  "Image & video · OpenAI": "Image et vidéo · OpenAI",
  "Video & 3D · fal": "Vidéo et 3D · fal",
  "Desktop navigation · Cloudflare Jev / Clef":
    "Navigation sur le bureau · Cloudflare Jev / Clef",
  "Desktop navigation · Laya": "Navigation sur le bureau · Laya",
  "Account-wide Cloudflare token, account ID, and AI Gateway details. Shared by Workers AI, xAI Gateway, and desktop navigation.":
    "Jeton Cloudflare, identifiant du compte et paramètres AI Gateway communs à Workers AI, à xAI Gateway et à la navigation sur le bureau.",
  "OpenAI API key for chat and media models.":
    "Clé API OpenAI pour les modèles de conversation et de génération de médias.",
  "Gemini API key for chat and media models.":
    "Clé API Gemini pour les modèles de conversation et de génération de médias.",
  "xAI API key for chat and image models.":
    "Clé API xAI pour les modèles de conversation et de génération d’images.",
  "Anthropic API key for chat models.":
    "Clé API Anthropic pour les modèles de conversation.",
  "OpenRouter API key, optionally with a custom base URL.":
    "Clé API OpenRouter avec une URL de base personnalisée facultative.",
  "Stability API key for image models.":
    "Clé API Stability pour les modèles de génération d’images.",
  "Replicate API token for image and video models.":
    "Jeton API Replicate pour les modèles de génération d’images et de vidéos.",
  "fal API key for video and 3D models.":
    "Clé API fal pour les modèles de génération de vidéos et d’objets 3D.",
  "Meshy API key for 3D models.": "Clé API Meshy pour les modèles 3D.",
  "Tripo API key for 3D models.": "Clé API Tripo pour les modèles 3D.",
  "Optional self-hosted Laya key and base URL for desktop navigation.":
    "Clé et URL de base facultatives de Laya autohébergé pour la navigation sur le bureau.",
}

export function providerText(text: string, tr: Translate) {
  if (tr.base !== "fr") return text
  if (Object.hasOwn(french, text)) return french[text]
  const key =
    /^(Anthropic|Gemini|Groq|Meshy|OpenAI|OpenRouter|Stability|Tripo|fal|xAI) API key$/.exec(
      text,
    )
  return key ? `Clé API ${key[1]}` : text
}

type Field = { label: string; placeholder: string; hint?: string }
export function localizeField<T extends Field>(field: T, tr: Translate) {
  return {
    ...field,
    label: providerText(field.label, tr),
    placeholder: providerText(field.placeholder, tr),
    hint: field.hint && providerText(field.hint, tr),
  }
}

export function localizeVaultEntry<
  T extends {
    fields: Field[]
    description: string
    usedBy: string[]
  },
>(entry: T, tr: Translate): T {
  return {
    ...entry,
    fields: entry.fields.map((field) => localizeField(field, tr)),
    description: providerText(entry.description, tr),
    usedBy: entry.usedBy.map((usage) => providerText(usage, tr)),
  }
}
