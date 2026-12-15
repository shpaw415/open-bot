# Model discovery

`GET /api/model-inventory?scope=personal&kind=image&provider=google` reads catalog metadata. The control plane resolves saved or vault credentials for that scope; team reads require an admin. Discovery never runs inference or writes the selected model. Keep saved IDs and built-ins when a list omits them: a listing is neither an entitlement check nor proof that a generation will succeed.

## Reachable support matrix

Checked against `inventory-source.ts`, the provider catalogs, `voice-catalog.ts`, `viking-models.ts`, `watchdog-daemon.ts` and the desktop `gen-*` request formats. Provider IDs below are configuration IDs, not vault slugs. Authenticated protocols were checked with fixtures or source review only. On 2026-12-15 anonymous GETs through the adapters returned 152 fal video entries (134 passed local guards), 20 fal 3D entries and 16 Jina embedding entries. These counts can change.

| Provider IDs | Kinds | GET and compatibility limits |
| --- | --- | --- |
| `cloudflare-workers-ai` | image, embedding, vlm | [Workers AI](https://developers.cloudflare.com/workers-ai/models/) account `ai/models/search`, bearer. Use `name`, not numeric/UUID `id`. Text-to-Image, Text Embeddings, and vision tasks; multimodal Text Generation inferred from metadata. Image-to-Text alone doesn't prove OpenAI chat support. |
| `workers-ai`, `cloudflare-clef`, `cloudflare-stt`, `cloudflare-tts` | watchdog, system1, stt, tts respectively | Same search. Text Generation excludes Clef; only System 1 strips `@cf/cloudflare/` from Clef names. Automatic Speech Recognition and Text-to-Speech still require a voice catalog match. |
| `openai`, `openai-stt`, `openai-tts` | image, video, embedding, watchdog, vlm; stt and tts respectively | [Models](https://platform.openai.com/docs/api-reference/models/list) `data[].id`, bearer. Family heuristics separate GPT Image/DALL-E, Sora, embeddings, speech and chat. Watchdog sends `max_tokens` and `temperature:0`; newer reasoning models are conservatively flagged. |
| `google`, `gemini` | image/video; embedding respectively | [Gemini models.list](https://ai.google.dev/api/models) `v1beta/models`, `x-goog-api-key`, `nextPageToken` → `pageToken`. Strip `models/`. Check advertised methods: Imagen `predict`, Gemini image `generateContent`, Veo `predictLongRunning`, embeddings `embedContent`. Missing methods leave family inference only. |
| `xai`, `xai-stt` | image, video, watchdog; stt respectively | [xAI](https://docs.grok.com/developers/rest-api-reference/inference/models.md) bearer `v1/image-generation-models`, `video-generation-models`, `language-models` (`models[].id` and aliases, check text input when advertised). Speech uses general `v1/models` (`data`); it may omit STT. |
| `groq-stt` | stt | [Groq](https://console.groq.com/docs/models) `openai/v1/models`, bearer; only catalogued Whisper IDs are selectable. |
| `fal` | video, model3d | Public [model search](https://fal.ai/docs/platform-apis/v1/models.md), `category=text-to-video` or `text-to-3d`, `has_more`/`next_cursor`. Preserve `endpoint_id` including nested paths. Category cannot guarantee prompt-only inputs or a compatible video/GLB response. |
| `replicate` | image, video | [Collections](https://replicate.com/docs/reference/http#collections.get) `v1/collections/text-to-image` or `text-to-video`, bearer. Curated subset only. Require `is_official` for unversioned `owner/name` predictions. |
| `jina`, `cohere` | embedding | Public [Jina list](https://api.jina.ai/v1/models): strip `jina-ai/`, exclude rerankers and late-interaction models. [Cohere](https://docs.cohere.com/reference/list-models) bearer `v1/models?endpoint=embed`, `models[].name`, `next_page_token` → `page_token`. Dimensions are hints from metadata or known defaults, never inferred from token limits. |

Video choices also pass the shared image exclusion and provider patterns. Unknown speech IDs remain visible as unsupported; xAI TTS has no model parameter. Preview and deprecation are advisory. Neither a missing ID nor an unsupported flag migrates existing settings.

**Built-in/manual only:** `xai-gateway` (Cloudflare credentials must never reach xAI), Stability, Meshy, Tripo, Replicate 3D (mixed input types), Jev, Laya, self-hosted Clef, custom watchdog, Voyage, DashScope, MiniMax, Volcengine, Ollama, LiteLLM, local and custom-compatible bases. OpenCode-sourced VLMs use the desktop model picker. Additional VLM branches in the adapter do not imply route support: only Workers AI and OpenAI are discoverable custom VLM sources here.

## Request and failure boundaries

The adapter builds fixed HTTPS destinations from the kind/provider pair. Saved bases are equality checks only, including the exact same-account Workers `/v1` and Clef run path. Redirects are errors. Pagination tokens are encoded query values; returned links are never fetched. Even public lists require a configured key at the route, but fal and Jina receive no key.

Workers requests 50 per page with deprecated entries included. Validate page/count and stable totals when supplied; page/count-only responses require a following empty page, not a guessed last page. Duplicate Workers names, inconsistent totals, cursor loops, malformed pages, or exceeded budgets fail the refresh rather than publish partial results. Limits: 20 pages, 2 MiB per page, 5,000 rows and 5,000 returned IDs, caller cancellation. Catalog changes during pagination can still cause omissions.

Offline checks: `bun test apps/control/src/model-inventory.test.ts apps/control/src/model-inventory-route.test.ts apps/control/src/inventory-source.test.ts`.
