# Worker binding reference

Use this to check a proposed capability against the [starter](create.md). Each plugin Worker has one role. The handler returns a proposal. Control verifies the caller, grant and result before committing effects.

| Declaration | What the module receives or returns | Authority |
| --- | --- | --- |
| `worker.triggers[]` | One literal POST. The argument matches `input` or the imported request. | Control checks the endpoint credential and event ID. A named secret grants verification only. |
| `worker.imports[]` | Return `env.LOG.observe(reading)` or `env.LEDGER.record(order)`. | Owner binds one method to an approved provider revision in the same account. |
| `worker.exports[]` | Return `env.receipt(row)` for `database.receipt` on one declared table. | The provider owns its private ledger. Control generates the receipt and fingerprint. |
| `worker.objects[]` | Resolve `env.ROOMS.getByName(input.room)` and return `room.commit({count, alarmMs})`. | Per-room membership and method grants. Check alarm permission separately. |
| `worker.socket` | Control delivers commands to the room handler and broadcasts committed counts. | Owner approval on the active revision plus room access. |

For a [service pair](integration.md), compare the versioned interface, method, request field names and types and response `{"receipt":"string"}`. Allowed request values are strings, safe integers and booleans. Reject extra fields. Desktop service `input` and `output` maps use a different format.

For [rooms](rooms.md), v1 supports increment and alarm reset. V2 adds optional decrement and a host-maintained peak. Match the [socket protocol](socket.md) to the object version. A static report lists requested capabilities, including possible alarms. It cannot prove a grant is active.

## Site contracts are separate

Site `bindings.DB` supplies serialized read-only notes through `input.data` to **every** HTTP handler, including public routes. Site `bindings.ROOMS` supports the member-only [live counter](live.md). Neither exposes a plugin database. Never assume a general environment, direct network access, raw secrets or a desktop bridge.
