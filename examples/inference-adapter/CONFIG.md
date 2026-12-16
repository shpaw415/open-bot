# Ollama text chat

Set `models` to a model available on your Ollama account. In Config → Providers,
review the destination and enter your API key there. The broker sends conversation
history to `https://ollama.com/api/chat` with Bearer authentication. The adapter
runs in isolated Docker without network access and never receives the key.

`adapter.ts` passes text messages to Ollama and converts either a complete JSON
reply or newline-delimited JSON fragments. Test both offline from the repository
root with `bun test packages/plugin-kit/src/providers.test.ts`.
