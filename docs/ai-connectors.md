# AI connectors and model access

A connector adds a destination to Open Bot. A grant lets one consumer send input to one authorized model. Both actions happen in **Config → Providers**. Installing a plugin grants neither. Existing provider manifests and unversioned ChatAdapter exports continue to work.

## Connect an application

1. Configure the upstream provider. For a plugin provider check the destination and protocol, then authorize, discover if offered, and test. A live test can spend credits. Select the desired service for embeddings or media. For a desktop model sign in and open the desktop first.
2. Choose **Manage access**. Pick a plugin or **External tool**, then the model, execution mode shown beside it, and lifetime. Each grant lasts 5, 15, 60 or 1440 minutes. Real desktop execution requires a separate check and permits one attempted request within 5 or 15 minutes, including failed attempts. Treat this as full access to the account's desktop. A plugin can send its own instructions during that turn.
3. For an external client, copy the displayed base URL, single-model key and exact model ID. The key is shown once. Use the instance's HTTPS URL from an external client. Keep the key in the client's secret store. A plugin uses its SDK without a key.
4. Refresh to see usage and revoke any grant. Plugin upgrades, reinstalls or disabling a consumer change its installation revision. Reauthorize after a change. Instance, local and managed grants also need renewal after control restarts. Unavailable models never fall back to another endpoint. Revocation stops further gateway calls and interrupts streams. It cannot retract data sent upstream or undo commands the agent already ran.

Example using a standard OpenAI client with `OPENAI_BASE_URL` set to the displayed URL ending in `/api/ai/v1` and `OPENAI_API_KEY` set privately.

```python
from openai import OpenAI

client = OpenAI()
model = client.models.list().data[0].id
reply = client.chat.completions.create(
    model=model, messages=[{"role":"user","content":"Summarize this paragraph…"}]
)
print(reply.choices[0].message.content)
```

### Compatibility

| Operation relative to the base URL | Contract |
| --- | --- |
| GET /models | Granted IDs, kind, execution, capabilities and limits. IDs can contain slashes. Use the entire ID. |
| POST /chat/completions | Chat messages and optional SSE streaming. Same-protocol providers may expose tools, reasoning, vision and structured output. |
| POST /responses | Stateless text input or message list, optional instructions and SSE. No previous response IDs, provider storage, background runs or hosted tools. |
| POST /embeddings | Text or array of texts. Float or base64 results. |
| POST /images/generations, /videos/generations, /models3d/generations | Selected plugin service, model and prompt, synchronous base64 reply. Voice services keep their existing service routes. |
| GET /usage | Attempt count, last use and reported token totals for the consumer's grants. |

`desktop/default` resolves the saved desktop provider and model only when that exact pair is granted. The catalog filters by user, installation, provider consent, selected service and model. Team members subject to the personal provider lock cannot use personal grants. A desktop LLM token or sandbox thread token cannot mint grants or act as a connector key. The API returns 400 for incompatible requests, 401/403 for missing access, 429 for limits and 502 on provider failure. Limit concurrent inference to four calls per account. Token counts depend on upstream reporting. Custom instance callbacks should honor the supplied signal, requested generation options and token limits.

Only use text when crossing between Anthropic Messages, Responses and Chat Completions. CLI and ACP run their own tools, accept text and lack client-controlled generation limits. A sandbox program runs in a disposable offline container. Existing signed-in subscription CLIs require a real desktop grant. The gateway never copies their authentication files into a sandbox. Normal sandbox threads remain separate. Existing page servers and plugin executables run as the desktop user. Gateway permissions constrain gateway access and do not isolate arbitrary installed desktop code. Avoid exposing AI calls from public hooks.

## Build a connector

Use the [HTTP](../examples/inference-provider), [versioned adapter](../examples/ai-connector), [runtime](../examples/inference-runtime) or [service](../examples/inference-services) examples. The desktop creator guide is [ai-connectors.md](../images/opencode/seed/skills/plugin-creator/ai-connectors.md). Review the [schema](../packages/plugin-kit/schema/open-bot.plugin.schema.json) and [SDK types](../packages/plugin-kit/src/connector.ts).

```sh
ob-plugin new my-chat --template provider-adapter
cd ~/plugins-create/my-chat
ob-plugin provider discover .
# After council review and closure for the exact revision
ob-plugin provider validate .
ob-plugin provider simulate .
```

The adapter runs without a network in a separate container. Open Bot adds the credential to a single approved destination. Use the version 1 contract for text or the existing ChatAdapter when the provider needs native tool deltas. Changing the adapter, endpoint, auth or discovery mapping requires a new authorization. Marketplace authors should choose the `ai-connectors` category and describe data, cost and runtime permissions in CONFIG.md.

## Operator configuration

These optional environment variables are JSON objects in the control service. Recreate control after changing them. No database migration is required.

- `OPEN_BOT_PLUGIN_RUNTIMES` maps trusted runtime names to commands. The operator and manifest must agree on protocol and execution. Existing declarations without execution retain desktop behavior. A sandbox runtime image needs /usr/bin/env, /usr/bin/python3 and the named program. Preload an audited image with a digest pin, no embedded credentials and no host dependencies. The default is the desktop image with a clean environment. It runs unprivileged with a temporary /tmp, no network, no desktop mounts, a read-only root and bounded resources. CLI programs read one JSON line with model and messages and emit plain text. ACP uses a fresh session. Example below.

```json
{"writer":{"protocol":"cli","execution":"sandbox","argv":["/usr/local/bin/writer","--stdin"],"image":"my-offline-writer:1"}}
```

- `OPEN_BOT_LOCAL_CONNECTORS` exposes operator-approved, keyless Chat Completions servers. The URL must be reachable from control. Every eligible account can grant access, so use an endpoint intended for shared use. Only the operator controls the destination. Redirects are rejected. Keep the service on an isolated trusted network.

```json
{"lab":{"baseUrl":"http://ollama:11434/v1","models":["my-model"]}}
```

- `OPEN_BOT_CONNECTOR_OAUTH` registers **public clients** with trusted HTTPS endpoints. Register the exact callback with the issuer. Use one authorization endpoint with PKCE or one device endpoint. The profile's baseUrl must match the provider's normalized API prefix exactly. Use a dedicated issuer client and narrow scopes. The manifest references a profile by name, for example `"auth":{"type":"api-key","vault":"chat","oauth":"example"}`. The user starts sign-in, follows the link and returns to the same dashboard session to finish. For devices enter the displayed code and respect the polling interval. Pending state expires after at most ten minutes or a control restart. Refresh tokens remain in the personal provider key record. Revocation clears local credentials. Revoke issuer-side consent separately when necessary.

```json
{
  "example":{"baseUrl":"https://api.example.org/v1","clientId":"public-client","authorize":"https://id.example.org/authorize","token":"https://id.example.org/token","redirect":"https://bot.example.org/api/providers/connector-callback","scope":"chat"},
  "device":{"baseUrl":"https://api.example.org/v1","clientId":"device-client","device":"https://id.example.org/device","token":"https://id.example.org/token","scope":"chat"}
}
```

## Rollout and verification

Ship control, dashboard, plugin-kit, plugin-server, desktop CLI and skills together with `bun run update`. Marketplace listing changes deploy separately. Roll back by revoking grants first, then reverting the release. Older manifests remain usable. Older validators reject the new fields. Avoid publishing a new connector until the instance and marketplace understand its manifest.

```sh
TEST_ADAPTER_DOCKER=1 bun test apps/control/src/ai-gateway.test.ts apps/control/src/inference-adapter.test.ts apps/control/src/cli-bridge/external.test.ts
bun test examples/ai-connector packages/plugin-kit/src/providers.test.ts packages/plugin-server/src/types-parity.test.ts
```
