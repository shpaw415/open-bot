# Add or consume an AI model

Choose one role first. A **consumer** uses a granted model. A **provider** adds a model to the picker. Never ask for a subscription credential in chat, read a desktop auth file, or relay an untrusted prompt to the desktop bridge.

## Choose a model before coding

1. Record the task in `DIRECTIVE.md`. What input and output does it need? Does it require vision, tools, a minimum context window or a specific embedding dimension? Respect the user's model choice, privacy constraints and budget.
2. **Check Open-bot AI first.** For chat, run `ob-thread models` and look for connected `open-bot-ai/` IDs. This lists candidates only. Check which models the user can grant in **Config → Providers → Manage access**. The gateway currently offers Open-bot AI for chat inference. For embeddings or media, check the corresponding service there. Never infer capabilities from a model name or change the user's chat settings.
3. Prefer a suitable Open-bot AI model. **Only if none fits or the provider is unavailable**, propose a compatible third-party model. Explain the gap, what data goes where and any cost before the user grants access. If the catalog failed to load, verify availability first. A missing grant alone says nothing about model fit.

## Use a granted model

For chat discovery and inference add `"permissions":{"ai":["models","chat"]}` to the manifest. Ask only for needed scopes. Use `embeddings` or `media` for those operations and `usage` for metering. Sandbox or desktop agents also require chat. A provider plugin cannot call its own connector through this gateway.

In `CONFIG.md`, explain how to grant the installed plugin the exact model in **Manage access** for a limited duration. A desktop grant permits one attempted turn with real file, account, tool and network access. Explain why that is needed before asking. Never escalate to desktop automatically.

`ctx.ai.models()` lists only current grants. Filter by `kind`, `execution`, required `capabilities` and `limits` before ranking providers. Verify each requirement (e.g. `m.capabilities.vision === true`). `select()` just returns the first match. For short text, this `@open-bot/plugin-server` owner route offers choices until the user saves a full ID in a string setting named `model` (default empty).

```ts
const grants = await ctx.ai.models().catch(() => null)
if (!grants) {
  return Response.json({ error: "Could not list models. Check Manage access." }, { status: 503 })
}
const matches = grants.filter(
  (m) => m.kind === "chat" && m.execution === "inference",
)
const saved = ctx.config.read().settings.model
if (!saved) {
  const preferred = matches.filter((m) => m.id.startsWith("open-bot-ai/"))
  const choices = preferred.length ? preferred : matches
  return Response.json({ choices: choices.map((m) => m.id) })
}
const model = matches.find((m) => m.id === saved)
if (!model) return Response.json({ error: "Check Manage access." }, { status: 403 })
const result = await ctx.ai.chat({
  model: model.id,
  messages: [{ role: "user", content: "Summarize this paragraph…" }],
}).catch(() => null)
if (!result) return Response.json({ error: "Model request failed." }, { status: 502 })
return Response.json({ answer: result.choices[0]?.message.content })
```

If the list is empty or access is missing, point to **Manage access**. Stop if a grant is refused, revoked or expired, or if a call fails. Never retry on a different model. Test with third-party grants listed first, no suitable Open-bot AI model, and a revoked grant for the saved ID.

A dashboard app can use the same methods on `window.openbot.ai` when available. Also see models(), responses(input), embed(input), media(kind,input) and usage(). These helpers return completed JSON. Use the REST endpoint for streaming from external software. Never send a page token, the desktop token or a provider secret to browser code. Keep paid work off public routes. If the user wants the selected model, `desktop/default` only works while that exact model is granted.

## Add a provider

1. Search first and follow `directive.md`. Create a project with `ob-plugin new NAME --template provider-http`, `provider-adapter` or `provider-agent`. Keep the starter smoke test and replace placeholder IDs, URLs and CONFIG.md. Pick category `ai-connectors`.
2. Use `providers[]` and the [manifest reference](../plugin/reference/manifest-fields.md). HTTP with a supported protocol needs no code. Discovery can map `{"path":"/catalog","list":"models","id":"slug"}` to the array and its ID field. Omit optional fields for data[].id. A custom API-key header such as `x-access-key` or an operator OAuth profile slug goes in auth.header or auth.oauth, never both. Use no vaultRead permission for a provider key.
3. For custom text JSON, export a single `{apiVersion:1,chat:{request,response,stream?}}` object satisfying ConnectorV1. The scaffold includes the type-only contract and offline fixtures. Return `{text,finish:"stop"}` with optional `usage:{input,output}`. Yield text fragments from stream, mark the last one with finish and throw on truncation. Only the broker makes a network call. Legacy ChatAdapter remains available for native OpenAI envelopes.
4. For CLI/ACP prefer `execution:"sandbox"` with an operator-registered offline program. Match the runtime slug exactly and leave executable paths out of the manifest. Subscription agents requiring an existing login need separate explicit desktop authorization. Never silently switch to desktop.
5. Run `ob-plugin provider discover DIR` to print declared models and discovery settings. Follow `review.md` before validation or execution. After closing the approved council run `ob-plugin provider validate DIR`, then `ob-plugin provider simulate DIR` or `ob-plugin provider test DIR`. Both run the approved offline tests. Include bad JSON, missing final chunk, empty catalog, cancellation and denied access in the test plan. After install verify **Discover models** and **Test connection** with the user in Config → Providers. Live checks may cost money. Confirm the model appears in the picker and disappears on revocation.
