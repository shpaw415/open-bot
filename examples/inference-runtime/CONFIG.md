# Desktop chat runtimes

The operator sets `OPEN_BOT_PLUGIN_RUNTIMES` in the control plane environment to a JSON object. Replace these sample paths and arguments with trusted commands installed inside the user's desktop. Each slug and protocol must match the manifest. Only the operator supplies `argv`, starting with an absolute executable path.

```json
{
  "desktop-agent": {"protocol":"acp", "argv":["/usr/local/bin/example-agent", "acp"]},
  "desktop-writer": {"protocol":"cli", "argv":["/usr/local/bin/example-writer", "--stdin"]}
}
```

The dashboard displays every argument. Never put secrets in `argv`. After changing the registry, recreate the control container. Changing the command or arguments requires fresh authorization; replacing a binary at the same path does not.

Authorize each provider in **Config → Providers**. Each turn starts a fresh process as `agent` inside your desktop. It receives conversation text and can use your existing login, desktop files and network. `auth: {"type":"none"}` means the broker supplies no key. Text-only chat does not sandbox the program.

- **ACP:** `default` keeps the agent's default model. Other IDs such as `fast` are passed to `session/set_model`; list only models the agent supports.
- **CLI:** Read one JSON object from stdin, for example `{"model":"writer","messages":[{"role":"user","content":"Hello"}]}`. Write only the plain-text reply to stdout and exit. Send diagnostics to stderr.

Declare static models only. Omit `baseUrl`, `entry`, `discovery` and model capabilities (tools, vision and reasoning must be absent or false).
