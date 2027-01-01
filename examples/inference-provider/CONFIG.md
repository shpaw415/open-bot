# Chat provider example

## Optional key pool

After setup, Config → Providers supports up to three optional backup keys for the same destination. Use accounts with the same model access and data policies. Replacing the primary keeps backups; revoking access removes the whole pool.

- **Primary** (default) always sends only the primary key.
- **Failover** starts with the first available key, preferring the primary.
- **Rotate** distributes requests across available keys in round-robin order.

The latter two modes skip cooling keys and try the next key only on HTTP 401, 429 or 503 before a response stream opens. Retry-After sets the cooldown; otherwise it is five minutes for 401 and 30 seconds for 429 or 503. If no key is available the call fails. The broker never changes the provider or model, or retries an interrupted stream or ambiguous network failure. Refresh status shows the HTTP result, not proof that generation finished.

## Setup

Replace the placeholder URL and model with your trusted service before installing. Use a public HTTPS DNS name on port 443 with a fixed API prefix. No credentials, query, redirects, custom headers or local endpoints. For a keyless service use `"auth":{"type":"none"}`.

Set `baseUrl` to the API prefix **including `/v1`**, for example `https://api.example.com/v1`. Choose the streaming protocol your service supports. The SDK appends the operation path, so leave it out of `baseUrl`.

| `protocol` | SDK | Request with the example prefix |
| --- | --- | --- |
| `openai-compatible` (example manifest) | OpenAI-compatible Chat Completions | `POST /v1/chat/completions` |
| `anthropic-messages` | Native Anthropic Messages | `POST /v1/messages` |
| `openai-responses` | Native OpenAI Responses | `POST /v1/responses` |

All three use the same auth and model fields. Keep `discovery.path` as `/models` for `GET /v1/models`, or omit discovery for a static catalog.

For a CLI-enabled build, run `ob-plugin verify ID --json`. The protected owner card displays the destination and requests approval for the connection test. The owner enters a dedicated API key there if needed. Continue verification after approval. Older releases without CLI setup use **Config → Providers**. Never put it in chat or the manifest. The vault slug labels an isolated per-installation, per-provider key. No `vaultRead` or `vaultCreate` permission is necessary. The desktop can call the approved service even outside interactive chat (for example, automations). Team members cannot enable personal inference in team mode.

The optional **Discover models** action runs `GET /models` (OpenAI `data[].id`, up to 128 valid IDs). The last successful list supplements static models; static metadata wins. Provide at least one static model or discovery. Default limits: 128000 context and 8192 output capped by context; tools on, vision and reasoning off. **Test connection** sends “Hi” to the first model with one output token; charges may apply. Select the namespaced provider in the usual model picker after OpenCode reloads.

Disable pauses access; re-enable restores it. Rotate the key in **Config → Providers** and rediscover to refresh the account catalog. Revoke or uninstall clears access. Changes to the protocol, destination, auth, or discovery require fresh authorization. Re-select a valid model for any saved references to removed providers.
