# Durable room counter

Use `examples/room-counter/` for the plugin contract, or `examples/live-room/` for the same counter with a socket. Declare this single `worker.objects` entry. Omit imports, exports, triggers and database declarations.

```json
{"binding":"ROOMS","namespace":"rooms","version":1,"methods":["increment"],"alarms":true}
```

The function receives `{room, count, amount, alarm}` and `env`. Resolve only the authorized room via `env.ROOMS.getByName(input.room)`. Return a proposal with `room.commit({count, alarmMs})`. Control serializes updates and persists the state and receipt before acknowledgment. Keep state out of module globals.

- On increment, add the requested amount to the existing count. The example replaces the reset alarm with `alarmMs: 60000` on every increment.
- On alarm delivery, commit count zero with `alarmMs: 0` to clear the alarm. Use an integer from 1,000 to 86,400,000 ms to schedule a replacement.
- Without alarm permission use `alarmMs: -1` on increments to preserve the alarm. Attempting a reset or replacement without permission rejects the entire command.

Check `descriptor.objects` and the membership, increment and alarm entries under `requiresOwnerGrant`. The owner authorizes each room separately. Leave commands and alarm scheduling to the pilot. For disconnects see [plugin WebSockets](socket.md).

## Occupancy and peak

Use `examples/occupancy/` for `rooms.v2`. Declare `version: 2` and `methods: ["increment", "decrement"]`. The host adds `version`, `peak`, `method` and `alarms` to the input. On `reset` propose zero. Otherwise add or subtract `amount` as requested. Keep the count nonnegative. Return only `count` and `alarmMs` through `commit`. The host computes the peak. Use `alarmMs: -1` when `alarms` is false.

An upgrade keeps the same plugin ID. Ask the owner to review each migration. Migration preserves the count and sequence and initializes the peak to the current count. Older code cannot reopen that room. Check decrement and background reset permissions separately. Enabling alarms resumes a pending reset. See [socket versions](socket.md).
