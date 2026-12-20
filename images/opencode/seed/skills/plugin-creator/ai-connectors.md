# Add or consume an AI model

Choose one role first. A **consumer** uses a granted model. A **provider** adds a model to the picker. Never ask for a subscription credential in chat, read a desktop auth file, or relay an untrusted prompt to the desktop bridge.

## Use a model

Add `"permissions":{"ai":["models","chat"]}` to the manifest. Ask only for needed scopes. Available scopes are models, chat, embeddings, media, usage, sandbox and desktop. Sandbox or desktop agents also require chat. A provider plugin cannot call its own connector through this gateway.

The user opens Config → Providers → Manage access and grants the plugin one model for a limited duration. A desktop grant permits one attempted turn with real file, account, tool and network access. Explain why that is needed before asking. A refused or expired grant ends the request. Never retry on a different model.

```ts
// In a default owner route of @open-bot/plugin-server
const model = await ctx.ai.select({kind:"chat", execution:"inference"})
const result = await ctx.ai.chat({
  model:model.id, messages:[{role:"user",content:"Describe this text…"}]
})
return Response.json({answer:result.choices[0]?.message.content})
```

A dashboard app can use the same methods on `window.openbot.ai` when available. Also see models(), responses(input), embed(input), media(kind,input) and usage(). These helpers return completed JSON. Use the REST endpoint for streaming from external software. Never send a page token, the desktop token or a provider secret to browser code. Keep paid work off public routes. Choose an explicit model for a saved workflow. If the user wants the selected model, `desktop/default` only works while that exact model is granted.

## Add a provider

1. Search first and follow `directive.md`. Create a project with `ob-plugin new NAME --template provider-http`, `provider-adapter` or `provider-agent`. Keep the starter smoke test and replace placeholder IDs, URLs and CONFIG.md. Pick category `ai-connectors`.
2. Use `providers[]` and the [manifest reference](../plugin/reference/manifest-fields.md). HTTP with a supported protocol needs no code. Discovery can map `{"path":"/catalog","list":"models","id":"slug"}` to the array and its ID field. Omit optional fields for data[].id. A custom API-key header such as `x-access-key` or an operator OAuth profile slug goes in auth.header or auth.oauth, never both. Use no vaultRead permission for a provider key.
3. For custom text JSON, export a single `{apiVersion:1,chat:{request,response,stream?}}` object satisfying ConnectorV1. The scaffold includes the type-only contract and offline fixtures. Return `{text,finish:"stop"}` with optional `usage:{input,output}`. Yield text fragments from stream, mark the last one with finish and throw on truncation. Only the broker makes a network call. Legacy ChatAdapter remains available for native OpenAI envelopes.
4. For CLI/ACP prefer `execution:"sandbox"` with an operator-registered offline program. Match the runtime slug exactly and leave executable paths out of the manifest. Subscription agents requiring an existing login need separate explicit desktop authorization. Never silently switch to desktop.
5. Run `ob-plugin provider discover DIR` to print declared models and discovery settings. Follow `review.md` before validation or execution. After closing the approved council run `ob-plugin provider validate DIR`, then `ob-plugin provider simulate DIR` or `ob-plugin provider test DIR`. Both run the approved offline tests. Include bad JSON, missing final chunk, empty catalog, cancellation and denied access in the test plan. After install verify **Discover models** and **Test connection** with the user in Config → Providers. Live checks may cost money. Confirm the model appears in the picker and disappears on revocation.
