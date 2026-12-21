# Private SQLite provider

For a new service copy `examples/station-log/`. Export one versioned method and match its [consumer](webhook.md) exactly. The starter exports `telemetry.v1.observe` and returns `env.receipt({ ...reading, station: reading.station.toUpperCase() })`. The response is always `{"receipt":"string"}`.

Declare `database.receipt` on one private table. Reserve `receipt` as text primary key and `fingerprint` as required text. Add exactly one required column per request field. Strings use text, integers and booleans use integer. Omit indexes, unique flags and defaults. A first grant pins table, version, method and field types to this installation, even across revisions. An incompatible change needs a fresh provider installation. Keep the old data for recovery.

## Legacy orders

Start from `examples/ledger/open-bot.plugin.json` and `examples/ledger/worker.ts`. Compare the consumer's imported method with the provider's exported method. A single static check cannot choose or authorize a provider.

- Match interface `orders.v1`, method `record`, request `{"id":"string","amount":"integer"}` and response `{"receipt":"string"}` exactly. Contract shapes have 1–16 required fields, no extras. Strings allow 1,024 UTF-8 bytes, integers must be safe, and booleans are supported.
- In `worker.exports[].methods[]` set `effect` to `database.receipt` and `table` to `orders`. Match the private `dashboard.database.tables` schema. Use a text primary key `receipt`, required text `fingerprint` and `id`, and required integer `amount`. Leave business fields non-unique. Different events can carry the same order.
- Validate the order and return `env.receipt(order)`. The broker adds the receipt and input fingerprint, checks the grant, deduplicates and persists the row. The handler gets no SQL connection. Never generate receipt IDs or write through the desktop database CLI.

Run [checks](checks.md) on each checkout. For missing receipts, have the owner verify the exact intake-to-ledger revision grant. **View receipts** returns up to 20 matches from the latest 100 inserts. An empty recent view cannot prove a write failed. Avoid sending another event to find out.
