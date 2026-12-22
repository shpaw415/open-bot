# Integrate plugins and dashboard pages

Choose the caller first. These two paths have separate brokers and grants.

## External sender while the desktop sleeps

Use two [Worker checkouts](create.md) under the same owner. In `examples/sensor-hook`, `POST /readings` accepts `device`, `degrees` and `connected`. The host verifies `SENSOR_TOKEN`. The module maps the fields into this proposal.

```ts
return env.LOG.observe({
  station: report.device.trim(),
  temperature: report.degrees,
  online: report.connected,
})
```

In `examples/station-log`, match `telemetry.v1.observe` and return `env.receipt(row)`. Compare both [binding descriptors](bindings.md), including the table and response, before [handoff](automation.md). The owner activates both, issues the endpoint credential privately and binds `LOG.observe` to the provider revision. Give the external system the [sender contract](webhook.md). Never embed a sender secret in a browser or dashboard.

## Dashboard page calling a plugin service

For a private page server, use desktop plugin API 1.4.0 with top-level `services.imports`. Use a separate, trusted local provider with `services.exports`. A page server can call a stateless method using the server SDK.

```ts
const quote = await ctx.services.call("LEGACY", "quote", { cents: 1000 })
```

For this example declare binding `LEGACY`, interface `accounting.v1`, method `quote`, input `{"cents":"number"}` and output `{"total":"number"}`. Keep the call inside an authenticated owner route. Control checks the consumer page token. Keep that token out of the frame. The page needs the desktop.

Use [the plugin workflow](../plugin/SKILL.md). The operator pins the exact provider sources on a personal instance. Inspect `ob-plugin services`. The owner selects **Plugins → Services and permissions → Authorize these methods**. Recheck after either plugin changes. A desktop service grant cannot invoke a Worker binding or read its receipts. For a built-in live room UI use [owner sockets](socket.md).
