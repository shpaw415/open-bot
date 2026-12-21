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
