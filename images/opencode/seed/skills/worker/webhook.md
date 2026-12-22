# Plugin webhook and service call

Copy `examples/sensor-hook/` for a new API. Pair it with a separate [SQLite provider](ledger.md). Declare one POST trigger on a literal path like `/readings`, one import `LOG` and one versioned method `telemetry.v1.observe`. Set `trigger.secret` to a distinct uppercase name such as `SENSOR_TOKEN`. Control verifies the sender. Never put a credential in code, the manifest, an event or a log. No handler can read it.

Declare `trigger.input` for a different external shape, or omit it to accept the method request. The starter maps `{device, degrees, connected}` to `env.LOG.observe({station, temperature, online})`. Return that proposal. Control checks both shapes and the approved revisions. Use a fresh provider installation for an incompatible service change. Check the method, table and verify-only name before [handoff](manage.md).

## Legacy orders

Use `examples/intake/open-bot.plugin.json` and `examples/intake/worker.ts` for the isolated order API. Keep the roles separate. A second [ledger plugin](ledger.md) provides the service.

1. Declare `worker.imports[]` with binding `LEDGER`, interface `orders.v1` and method `record`. Its request is `{"id":"string","amount":"integer"}` and response is `{"receipt":"string"}`.
2. In `worker.triggers[]` map `kind: "webhook"`, method `POST`, literal path `/orders` to binding `LEDGER` and operation `record`. Static declarations alone cannot register arbitrary public handlers.
3. Reject an empty order ID or nonpositive amount. Return `env.LEDGER.record(order)`. This proposes a call. The host selects the approved provider revision. Check `LEDGER.record` in the static grant report.

## External sender contract

Give the owner these integration instructions. Never send a test event from the agent. Use the exact HTTPS URL displayed in Config → Endpoints, without query parameters. POST a JSON object up to 8 KiB with `Content-Type: application/json`, `X-Open-Bot-Worker-Secret` from the sender's secret store and `X-Open-Bot-Event-Id`. Use 1–128 ASCII characters starting with a letter or digit, followed by letters, digits or `._:-`.

Choose the body for the deployed trigger.

| Route | Example JSON |
| --- | --- |
| `/readings` | `{"device":"yard","degrees":21,"connected":true}` |
| `/orders` | `{"id":"sample","amount":2}` |

Keep the same event ID and body on uncertain delivery. Honor the retry delay on 429 or 503. Identical retries return the receipt. A changed payload under the same ID conflicts (409). Stop and reconcile via **View receipts**. A fresh ID can record another row.
