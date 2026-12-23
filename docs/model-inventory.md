# Model discovery

`GET /api/model-inventory?scope=personal&kind=image&provider=google` reads catalog metadata. The control plane resolves saved or vault credentials for that scope; team reads require an admin. Discovery never runs inference or writes the selected model. An omitted ID stays visible on the saved setting. A listing does not prove entitlement or guarantee successful generation.

## Reachable support matrix

Checked against `inventory-source.ts`, the provider catalogs, `voice-catalog.ts`, `viking-models.ts`, `watchdog-daemon.ts` and the desktop `gen-*` request formats. Provider IDs below are configuration IDs, not vault slugs. Authenticated protocols were checked with fixtures or source review only. On 2026-12-15 anonymous GETs through the adapters returned 152 fal video entries (134 passed local guards), 20 fal 3D entries and 16 Jina embedding entries. These counts can change.

| Provider IDs | Kinds | GET and compatibility limits |
| --- | --- | --- |
| `cloudflare-workers-ai` | image, embedding, vlm | [Workers AI](https://developers.cloudflare.com/workers-ai/models/) account `ai/models/search`, bearer. Use `name`, not numeric/UUID `id`. Text-to-Image, Text Embeddings, and vision tasks; multimodal Text Generation inferred from metadata. Image-to-Text alone doesn't prove OpenAI chat support. |
| `workers-ai`, `cloudflare-clef`, `cloudflare-stt`, `cloudflare-tts` | watchdog, system1, stt, tts respectively | Same search. Text Generation excludes Clef; only System 1 strips `@cf/cloudflare/` from Clef names. Automatic Speech Recognition and Text-to-Speech use tested adapters or a compatible [model schema](https://developers.cloudflare.com/api/ai/methods/get-model-schema/). |
| `xai-gateway` | image, video | [Cloudflare account models](https://developers.cloudflare.com/api/ai-gateway/models/methods/list/) filtered by author `xai`. Require the matching Grok family and text input modality. Strip the exact `xai/` prefix for the existing gateway route. Cloudflare credentials stay on Cloudflare. |
| `cloudflare-workers-ai` in OpenCode | chat | The connected desktop catalog owns chat IDs. Recompute host-owned output limits from models.dev, preserve user overrides and confirm changes on the running daemon. Known retired IDs are excluded and advisory badge updates do not restart the desktop. |
| `openai`, `openai-stt`, `openai-tts` | image, video, embedding, watchdog, vlm; stt and tts respectively | [Models](https://platform.openai.com/docs/api-reference/models/list) `data[].id`, bearer. Family heuristics separate GPT Image/DALL-E, Sora, embeddings, speech and chat. Watchdog sends `max_tokens` and `temperature:0`; newer reasoning models are conservatively flagged. |
| `google`, `gemini` | image/video; embedding respectively | [Gemini models.list](https://ai.google.dev/api/models) `v1beta/models`, `x-goog-api-key`, `nextPageToken` → `pageToken`. Strip `models/`. Check advertised methods: Imagen `predict`, Gemini image `generateContent`, Veo `predictLongRunning`, embeddings `embedContent`. Missing methods leave family inference only. |
| `xai`, `xai-stt` | image, video, watchdog; stt respectively | [xAI](https://docs.grok.com/developers/rest-api-reference/inference/models.md) bearer `v1/image-generation-models`, `video-generation-models`, `language-models` (`models[].id` and aliases, check text input when advertised). Speech uses general `v1/models` (`data`); it may omit STT. |
| `groq-stt` | stt | [Groq](https://console.groq.com/docs/models) `openai/v1/models`, bearer; only catalogued Whisper IDs are selectable. |
| `fal` | video, model3d | Public [model search](https://fal.ai/docs/platform-apis/v1/models.md), `category=text-to-video` or `text-to-3d`, `has_more`/`next_cursor`. Preserve `endpoint_id` including nested paths. Category cannot guarantee prompt-only inputs or a compatible video/GLB response. |
| `replicate` | image, video | [Collections](https://replicate.com/docs/reference/http#collections.get) `v1/collections/text-to-image` or `text-to-video`, bearer. Curated subset only. Require `is_official` for unversioned `owner/name` predictions. |
| `jina`, `cohere` | embedding | Public [Jina list](https://api.jina.ai/v1/models): strip `jina-ai/`, exclude rerankers and late-interaction models. [Cohere](https://docs.cohere.com/reference/list-models) bearer `v1/models?endpoint=embed`, `models[].name`, `next_page_token` → `page_token`. Dimensions are hints from metadata or known defaults, never inferred from token limits. |

Video choices also pass the shared image exclusion and provider patterns. Unknown speech IDs remain visible as unsupported; xAI TTS has no model parameter. Preview and announced deprecation are advisory. The desktop video helper consumes the personal catalog matched to the current account and credential. Only an explicit `--probe` can start a test job.

**Built-in/manual only:** Stability, Meshy, Tripo, Replicate 3D (mixed input types), Jev, Laya, self-hosted Clef, custom watchdog, Voyage, DashScope, MiniMax, Volcengine, Ollama, LiteLLM, local and custom-compatible bases. OpenCode-sourced VLMs use the desktop model picker. Additional VLM branches in the adapter do not imply route support: only Workers AI and OpenAI are discoverable custom VLM sources here.

## Request and failure boundaries

The adapter builds fixed HTTPS destinations from the kind/provider pair. Saved bases are equality checks only, including the exact same-account Workers `/v1` and Clef run path. Redirects are errors. Pagination tokens are encoded query values; returned links are never fetched. Even public lists require a configured key at the route, but fal and Jina receive no key.

Workers requests 50 per page with deprecated entries included. Validate page/count and stable totals when supplied; page/count-only responses require a following empty page, not a guessed last page. Duplicate Workers names, inconsistent totals, cursor loops, malformed pages, or exceeded budgets fail the refresh rather than publish partial results. Limits: 20 pages, 2 MiB per page, 5,000 rows and 5,000 returned IDs, caller cancellation. Catalog changes during pagination can still cause omissions.

Offline checks: `bun test apps/control/src/model-inventory.test.ts apps/control/src/model-inventory-route.test.ts apps/control/src/inventory-source.test.ts`.

## Background refresh and retirement

Control refreshes active providers at startup, on settings changes and about every 15 minutes. Matching requests share in-flight pages within one credential and scope. The last validated, encrypted snapshot can be served for 24 hours on a transient error. Authorization failures invalidate it. Each refresh checks the shipped default against the listing and logs the kind and provider when the default needs attention. Chat uses the separate OpenCode sweep. Neither sweep wakes a sleeping desktop.

Known [Workers AI retirements](https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/) remain excluded offline. A Workers speech REST response with HTTP 410 and code 5028 records the affected model for that credential. Missing IDs, timeouts and ordinary 404s do not change a pin. Select a replacement in Providers or ask the team admin to repair a shared setting. Changing an embedding model requires rebuilding a populated index even at the same dimensions.

For Cloudflare speech, **Save replacements** approves an ordered list for the saved model. The default is pinned. The first compatible alternative is eligible on the next request after confirmed retirement. Runtime rechecks the account, credential, model profile, speaker, language and transport. If no candidate qualifies the request stops. Clear the choices to return to pinned mode. Provider rates can differ. Other kinds require explicit replacement and exact connector grants stay unchanged.

Cloudflare TTS splits at sentence, word and grapheme boundaries. Built-in Aura limits default to 2,000 Unicode code points and honor smaller verified limits offline. A message may contain up to 16,000 code points in at most 16 parts. Multi-part requests join matching raw PCM samples into one WAV. Cancellation and errors stop subsequent calls.

## Verification and rollout

Run the inventory, voice, team, chat, video sync, embedding rebuild and dashboard tests separately under Bun 1.4.5, then `bun run typecheck` and `docker compose -f deploy/compose.yml config --quiet`. Rebuild desktop images and ship control, web, the AI package and Compose together via `bun run images && bun run update`. There is no schema migration. Set `OPEN_BOT_MODEL_REFRESH=0` to stop scheduled non-chat refresh and `OPEN_BOT_MODEL_AUTO=0` to ignore fallback policies. Restart control after changes. Keep the saved pins and retirement records on rollback.

Use a staging account to verify account search, model schemas, gateway metadata, one short and one multi-part synthesis, transcription, an idle chat refresh and media output. Confirm the last word plays, STOP cancels remaining chunks and a simulated retirement does not replay a paid request. The public Gateway catalog was checked read-only. Authenticated Cloudflare responses and synthesis were exercised with fixtures. Live account validation remains outstanding.
